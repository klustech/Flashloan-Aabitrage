"use strict";
// A deterministic stand-in for an Ethereum mainnet RPC, for scan benchmarks
// and tests. It answers the eth_calls the production DEX adapters make
// (router, factory and quoter identity, V2 router quotes, V3 quoter quotes)
// from a fixed universe of pools, after a configurable delay, and counts every
// call. Pool reserves and prices are synthetic; only the call pattern and its
// latency are meant to be realistic.
const { providers, utils, BigNumber } = require("ethers");
const { productionProfile } = require("../../server/config/productionProfile");
const { TokenRegistry } = require("../../server/market/tokenRegistry");
const { PoolRegistry } = require("../../server/market/poolRegistry");
const {
  getAmountOutV2,
  v3VirtualReserves,
} = require("../../server/scripts/ammMath");

const V2_ROUTER = new utils.Interface([
  "function getAmountsOut(uint256,address[]) view returns(uint256[])",
  "function getAmountsIn(uint256,address[]) view returns(uint256[])",
  "function factory() view returns(address)",
]);
const V2_FACTORY = new utils.Interface([
  "function getPair(address,address) view returns (address)",
]);
const V3_FACTORY = new utils.Interface([
  "function getPool(address,address,uint24) view returns(address)",
]);
const V3_ROUTER = new utils.Interface([
  "function factory() view returns(address)",
]);
const QUOTER_V1 = new utils.Interface([
  "function quoteExactInputSingle(address,address,uint24,uint256,uint160) returns(uint256)",
  "function quoteExactOutputSingle(address,address,uint24,uint256,uint160) returns(uint256)",
  "function factory() view returns(address)",
]);
const QUOTER_V2 = new utils.Interface([
  "function quoteExactInputSingle(tuple(address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns(uint256 amountOut,uint160,uint32,uint256 gasEstimate)",
  "function quoteExactOutputSingle(tuple(address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96)) returns(uint256 amountIn,uint160,uint32,uint256 gasEstimate)",
  "function factory() view returns(address)",
]);

// USD prices and decimals of the five scanned tokens.
const MARKET = {
  DAI: { usd: 1, decimals: 18 },
  WETH: { usd: 3500, decimals: 18 },
  USDC: { usd: 1, decimals: 6 },
  USDT: { usd: 1, decimals: 6 },
  WBTC: { usd: 95000, decimals: 8 },
};
// USD depth on each side of a pool.
const DEPTH = {
  uniswap_v2: 4_000_000,
  sushiswap_v2: 600_000,
  uniswap_v3: 3_000_000,
  pancake_v3: 400_000,
};

function rng(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
const raw = (symbol, usd) =>
  BigInt(
    Math.floor((usd / MARKET[symbol].usd) * 10 ** MARKET[symbol].decimals)
  );
const big = (n) => BigNumber.from(n.toString());
const pairKey = (factory, a, b, fee = 0) =>
  [utils.getAddress(factory), ...[a, b].map(utils.getAddress).sort(), fee].join(
    ":"
  );
const poolAddress = (n) =>
  utils.getAddress(`0x${(0xa000 + n).toString(16).padStart(40, "0")}`);

// Mispricing of each pool relative to the reference prices, at most
// +/- skewBps. Different pools for the same pair disagree, so arbitrage
// routes exist; most are still unprofitable after fees and the premium.
function buildUniverse({ seed = 1, skewBps = 40, env = {} } = {}) {
  const profile = productionProfile({
    PAPER_ONLY: "true",
    CONTRACT_ADDRESS: "0x00000000000000000000000000000000000000c0",
    BORROW_TOKENS: "DAI,WETH,USDC",
    BORROW_MIN_PROFIT_DAI: "1",
    BORROW_MIN_AMOUNT_DAI: "1",
    BORROW_MAX_AMOUNT_DAI: "50000",
    BORROW_MIN_PROFIT_WETH: "0.0005",
    BORROW_MIN_AMOUNT_WETH: "0.001",
    BORROW_MAX_AMOUNT_WETH: "15",
    BORROW_MIN_PROFIT_USDC: "1",
    BORROW_MIN_AMOUNT_USDC: "1",
    BORROW_MAX_AMOUNT_USDC: "50000",
    ...env,
  });
  const random = rng(seed);
  const tokens = new TokenRegistry(null, 1);
  const symbols = Object.keys(MARKET);
  for (const symbol of symbols)
    tokens.register({
      symbol,
      address: profile.tokens[symbol],
      decimals: MARKET[symbol].decimals,
    });
  const pools = [];
  let n = 0;
  for (let i = 0; i < symbols.length; i++)
    for (let j = i + 1; j < symbols.length; j++) {
      const [s0, s1] = [symbols[i], symbols[j]].sort((a, b) =>
        utils
          .getAddress(profile.tokens[a])
          .toLowerCase()
          .localeCompare(utils.getAddress(profile.tokens[b]).toLowerCase())
      );
      const token0 = utils.getAddress(profile.tokens[s0]),
        token1 = utils.getAddress(profile.tokens[s1]);
      for (const [dex, config] of Object.entries(profile.routers)) {
        // The simulated node answers Uniswap-style venues only.
        if (config.kind === "curve") continue;
        const tiers = config.feeTiers || [0];
        for (const feeTier of tiers) {
          if (feeTier && random() < 0.4) continue;
          const skew = 1 + ((random() - 0.5) * 2 * skewBps) / 10000;
          const depth = DEPTH[dex];
          const reserve0 = raw(s0, depth),
            reserve1 = raw(s1, depth * skew);
          const base = {
            dex,
            poolAddress: poolAddress(n++),
            router: utils.getAddress(config.router),
            factory: utils.getAddress(config.factory),
            token0,
            token1,
          };
          if (!feeTier) {
            pools.push({
              ...base,
              reserve0: big(reserve0),
              reserve1: big(reserve1),
            });
            continue;
          }
          // sqrtPriceX96 = sqrt(reserve1 / reserve0) * 2^96 and liquidity
          // = sqrt(reserve0 * reserve1) give these virtual reserves.
          const price = Number(reserve1) / Number(reserve0);
          const sqrtPriceX96 = BigInt(Math.floor(Math.sqrt(price) * 2 ** 96));
          const liquidity = BigInt(
            Math.floor(Math.sqrt(Number(reserve0) * Number(reserve1)))
          );
          pools.push({
            ...base,
            quoter: utils.getAddress(config.quoter),
            feeTier,
            sqrtPriceX96: big(sqrtPriceX96),
            liquidity: big(liquidity),
          });
        }
      }
    }
  return { profile, tokens, pools };
}

class SimulatedDexChain {
  constructor({ latencyMs = 50, ...options } = {}) {
    Object.assign(this, buildUniverse(options));
    this.latencyMs = latencyMs;
    this.calls = { total: 0 };
    this.active = 0;
    this.peakConcurrency = 0;
    this.byKey = new Map();
    for (const pool of this.pools)
      this.byKey.set(
        pairKey(pool.factory, pool.token0, pool.token1, pool.feeTier || 0),
        pool
      );
    this.contracts = new Map();
    for (const [dex, config] of Object.entries(this.profile.routers)) {
      if (config.kind === "curve") continue;
      const v3 = Boolean(config.feeTiers);
      this.contracts.set(utils.getAddress(config.router), {
        kind: v3 ? "v3Router" : "v2Router",
        config,
      });
      this.contracts.set(utils.getAddress(config.factory), {
        kind: v3 ? "v3Factory" : "v2Factory",
        config,
        dex,
      });
      if (v3)
        this.contracts.set(utils.getAddress(config.quoter), {
          kind: "quoter",
          config,
        });
    }
    this.block = null;
    this.provider = new SimulatedProvider(this);
  }
  // A new head: every pool's state is current at this block, as after a
  // successful PoolStateCache sync. `moveFraction` of the pools trade first.
  advance(number, { moveFraction = 0.1, seed = number } = {}) {
    const random = rng(seed);
    const changed = new Set();
    if (this.block)
      for (const pool of this.pools) {
        if (random() >= moveFraction) continue;
        const factor = 1 + (random() - 0.5) * 0.004;
        if (pool.feeTier) {
          pool.sqrtPriceX96 = big(
            BigInt(Math.floor(Number(pool.sqrtPriceX96) * Math.sqrt(factor)))
          );
        } else {
          pool.reserve1 = big(
            BigInt(Math.floor(Number(pool.reserve1) * factor))
          );
        }
        changed.add(pool.poolAddress);
      }
    else for (const pool of this.pools) changed.add(pool.poolAddress);
    this.block = {
      number,
      hash: utils.hexZeroPad(utils.hexlify(number), 32),
      parentHash: utils.hexZeroPad(utils.hexlify(number - 1), 32),
      baseFeePerGas: utils.parseUnits("20", "gwei"),
      timestamp: 1_800_000_000 + number * 12,
    };
    this.registry = new PoolRegistry(this.tokens);
    for (const pool of this.pools)
      this.registry.add({
        ...pool,
        stateBlock: number,
        stateTimestamp: Date.now(),
      });
    return { block: this.block, registry: this.registry, changed };
  }
  count(method) {
    this.calls.total++;
    this.calls[method] = (this.calls[method] || 0) + 1;
  }
  resetCounts() {
    this.calls = { total: 0 };
    this.peakConcurrency = 0;
  }
  pool(factory, a, b, fee = 0) {
    return this.byKey.get(pairKey(factory, a, b, fee));
  }
  reserves(pool, tokenIn) {
    const forward = utils.getAddress(tokenIn) === pool.token0;
    let r0 = pool.reserve0,
      r1 = pool.reserve1;
    if (pool.feeTier)
      ({ reserve0: r0, reserve1: r1 } = v3VirtualReserves(
        pool.sqrtPriceX96,
        pool.liquidity
      ));
    return forward ? [r0, r1] : [r1, r0];
  }
  amountOut(pool, tokenIn, amountIn, feeBps) {
    const [rIn, rOut] = this.reserves(pool, tokenIn);
    return getAmountOutV2(amountIn, rIn, rOut, feeBps);
  }
  amountIn(pool, tokenIn, amountOut, feeBps) {
    const [rIn, rOut] = this.reserves(pool, tokenIn);
    if (BigNumber.from(amountOut).gte(rOut))
      throw new Error("INSUFFICIENT_LIQUIDITY");
    return rIn
      .mul(amountOut)
      .mul(10000)
      .div(rOut.sub(amountOut).mul(10000 - feeBps))
      .add(1);
  }
  respond(to, data) {
    const target = this.contracts.get(utils.getAddress(to));
    if (!target) throw new Error(`SimulatedDexChain: no contract at ${to}`);
    const { kind, config } = target;
    const selector = data.slice(0, 10);
    if (kind === "v2Router") {
      const fn = V2_ROUTER.getFunction(selector);
      this.count(`v2.${fn.name}`);
      if (fn.name === "factory")
        return V2_ROUTER.encodeFunctionResult(fn, [config.factory]);
      const [amount, path] = V2_ROUTER.decodeFunctionData(fn, data);
      const pool = this.pool(config.factory, path[0], path[1]);
      if (!pool) throw new Error("UniswapV2Library: no pair");
      if (fn.name === "getAmountsOut")
        return V2_ROUTER.encodeFunctionResult(fn, [
          [amount, this.amountOut(pool, path[0], amount, 30)],
        ]);
      return V2_ROUTER.encodeFunctionResult(fn, [
        [this.amountIn(pool, path[0], amount, 30), amount],
      ]);
    }
    if (kind === "v2Factory") {
      this.count("v2.getPair");
      const [a, b] = V2_FACTORY.decodeFunctionData("getPair", data);
      const pool = this.pool(config.factory, a, b);
      return V2_FACTORY.encodeFunctionResult("getPair", [
        pool ? pool.poolAddress : utils.getAddress("0x" + "00".repeat(20)),
      ]);
    }
    if (kind === "v3Factory") {
      this.count("v3.getPool");
      const [a, b, fee] = V3_FACTORY.decodeFunctionData("getPool", data);
      const pool = this.pool(config.factory, a, b, Number(fee));
      return V3_FACTORY.encodeFunctionResult("getPool", [
        pool ? pool.poolAddress : utils.getAddress("0x" + "00".repeat(20)),
      ]);
    }
    if (kind === "v3Router") {
      this.count("v3.routerFactory");
      return V3_ROUTER.encodeFunctionResult("factory", [config.factory]);
    }
    const iface = config.quoterVersion === 2 ? QUOTER_V2 : QUOTER_V1;
    const fn = iface.getFunction(selector);
    this.count(`v3.${fn.name}`);
    if (fn.name === "factory")
      return iface.encodeFunctionResult(fn, [config.factory]);
    const args = iface.decodeFunctionData(fn, data);
    const [tokenIn, tokenOut, fee, amount] =
      config.quoterVersion === 2
        ? [args[0][0], args[0][1], args[0][3], args[0][2]]
        : [args[0], args[1], args[2], args[3]];
    const pool = this.pool(config.factory, tokenIn, tokenOut, Number(fee));
    if (!pool) throw new Error("Quoter: no pool");
    const feeBps = Number(fee) / 100;
    const result =
      fn.name === "quoteExactInputSingle"
        ? this.amountOut(pool, tokenIn, amount, feeBps)
        : this.amountIn(pool, tokenIn, amount, feeBps);
    return iface.encodeFunctionResult(
      fn,
      config.quoterVersion === 2 ? [result, 0, 0, 0] : [result]
    );
  }
}

class SimulatedProvider extends providers.BaseProvider {
  constructor(chain) {
    super({ name: "homestead", chainId: 1 });
    this.chain = chain;
  }
  async detectNetwork() {
    return { name: "homestead", chainId: 1 };
  }
  async delay() {
    const chain = this.chain;
    chain.active++;
    chain.peakConcurrency = Math.max(chain.peakConcurrency, chain.active);
    try {
      await new Promise((resolve) => setTimeout(resolve, chain.latencyMs));
    } finally {
      chain.active--;
    }
  }
  async call(transaction) {
    const tx = await utils.resolveProperties(transaction);
    await this.delay();
    return this.chain.respond(tx.to, utils.hexlify(tx.data));
  }
  async getBlock() {
    this.chain.count("getBlock");
    await this.delay();
    return this.chain.block;
  }
}

module.exports = { SimulatedDexChain, buildUniverse };
