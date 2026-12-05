const { Contract } = require("ethers");
const { bn, address } = require("../bot/units");
const { swapStep, validateOnce } = require("./base");
const { mapLimit } = require("../bot/asyncControl");

// Curve StableSwap pools hold several coins. The registry is pairwise, so a
// pool is registered once per pair of scanned coins (for the 3pool: DAI/USDC,
// DAI/USDT and USDC/USDT), each view keeping the pool address and the coin
// indices of its two tokens.
//
// Quotes are the pool's own get_dy at the quoted block, so they are exact.
// The state read for each view carries the balances of its two coins and a
// get_dy probe each way, a millionth of the input coin's balance. The probes
// give the marginal rate, fee included, that candidate scoring uses.
const POOL = [
  "function coins(uint256) view returns(address)",
  "function balances(uint256) view returns(uint256)",
  "function get_dy(int128,int128,uint256) view returns(uint256)",
];
const CURVE = 4; // DexType.CURVE in the executor

class CurveAdapter {
  constructor(provider, config, dex = "curve_3pool") {
    if (
      !config?.pool ||
      !Array.isArray(config.coins) ||
      config.coins.length < 2
    )
      throw new Error("Curve pool address and coins required");
    this.provider = provider;
    this.config = config;
    this.dex = dex;
    this.poolAddress = address(config.pool);
    this.coinList = config.coins.map(address);
    this.pool = new Contract(this.poolAddress, POOL, provider);
    this.validations = new Map();
  }
  // A pool's coins are fixed at deployment: check them against the profile once.
  coins(blockTag) {
    return validateOnce(this.validations, "coins", async () => {
      const coins = await Promise.all(
        this.coinList.map((_, i) => this.pool.coins(i, { blockTag }))
      );
      coins.forEach((coin, i) => {
        if (address(coin) !== this.coinList[i])
          throw new Error("Curve pool coin mismatch");
      });
      return coins.map(address);
    });
  }
  view(i, j) {
    // token0 is the lower address, as for every other pool in the registry.
    const [a, b] = this.coinList[i] < this.coinList[j] ? [i, j] : [j, i];
    return {
      dex: this.dex,
      poolAddress: this.poolAddress,
      router: this.poolAddress,
      coinIndex0: a,
      coinIndex1: b,
    };
  }
  async discoverPools(tokens, blockTag, signal) {
    await this.coins(blockTag);
    const scanned = new Set(tokens.map(address));
    const views = [];
    for (let i = 0; i < this.coinList.length; i++)
      for (let j = i + 1; j < this.coinList.length; j++)
        if (scanned.has(this.coinList[i]) && scanned.has(this.coinList[j]))
          views.push(this.view(i, j));
    return mapLimit(
      views,
      2,
      async (view) => ({
        ...view,
        ...(await this.getPoolState(view, blockTag)),
      }),
      signal
    );
  }
  indices(pool) {
    const i0 = pool.coinIndex0,
      i1 = pool.coinIndex1;
    if (
      !Number.isInteger(i0) ||
      !Number.isInteger(i1) ||
      i0 === i1 ||
      !this.coinList[i0] ||
      !this.coinList[i1]
    )
      throw new Error("Invalid Curve coin indices");
    return [i0, i1];
  }
  async getDynamicState(pool, blockTag) {
    const [i0, i1] = this.indices(pool);
    const [balance0, balance1] = await Promise.all([
      this.pool.balances(i0, { blockTag }),
      this.pool.balances(i1, { blockTag }),
    ]);
    const probe = (balance) => {
      const p = bn(balance).div(1_000_000);
      return p.gt(0) ? p : bn(1);
    };
    const probe01In = probe(balance0),
      probe10In = probe(balance1);
    const [probe01Out, probe10Out] = await Promise.all([
      this.pool.get_dy(i0, i1, probe01In, { blockTag }),
      this.pool.get_dy(i1, i0, probe10In, { blockTag }),
    ]);
    return {
      reserve0: bn(balance0),
      reserve1: bn(balance1),
      probe01In,
      probe01Out: bn(probe01Out),
      probe10In,
      probe10Out: bn(probe10Out),
      stateBlock: blockTag,
      stateTimestamp: Date.now(),
    };
  }
  async getPoolState(pool, blockTag) {
    if (address(pool.poolAddress) !== this.poolAddress)
      throw new Error("Curve pool mismatch");
    const [coins, state] = await Promise.all([
      this.coins(blockTag),
      this.getDynamicState(pool, blockTag),
    ]);
    const [i0, i1] = this.indices(pool);
    return { token0: coins[i0], token1: coins[i1], ...state };
  }
  async validatePool(leg, blockTag) {
    if (
      address(leg.poolAddress) !== this.poolAddress ||
      address(leg.router) !== this.poolAddress
    )
      throw new Error("Curve pool mismatch");
    const coins = await this.coins(blockTag);
    if (
      coins[leg.curveIndexIn] !== address(leg.tokenIn) ||
      coins[leg.curveIndexOut] !== address(leg.tokenOut)
    )
      throw new Error("Curve coin indices mismatch");
  }
  async quoteExactInput(leg, amount, blockTag) {
    await this.validatePool(leg, blockTag);
    return bn(
      await this.pool.get_dy(leg.curveIndexIn, leg.curveIndexOut, amount, {
        blockTag,
      })
    );
  }
  // StableSwap pools of this generation have no get_dx. The scanner asks for
  // exact-output quotes only to value gas through a Uniswap V2 WETH pool.
  async quoteExactOutput() {
    throw new Error("Curve pools have no exact-output quote");
  }
  buildSwapStep(leg, output, slippageBps) {
    return swapStep(leg, output, slippageBps, CURVE);
  }
}
module.exports = { CurveAdapter };
