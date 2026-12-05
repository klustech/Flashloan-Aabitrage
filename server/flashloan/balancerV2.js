const { Contract } = require("ethers");
const { bn, address } = require("../bot/units");

const ONE = bn(10).pow(18);

// Balancer V2 Vault flash loans. The Vault lends any token it holds, so the
// available liquidity is its whole balance of the token. The fee is a
// percentage (1e18 = 100%) that Balancer governance sets on the protocol fees
// collector; the Vault rounds it up.
class BalancerV2 {
  constructor(provider, config) {
    if (!config?.vault) throw new Error("Balancer Vault address required");
    this.provider = provider;
    this.vault = new Contract(
      address(config.vault),
      ["function getProtocolFeesCollector() view returns(address)"],
      provider
    );
  }
  // The Vault creates its fees collector once and never replaces it.
  collector() {
    this.collectorPromise ||= this.vault
      .getProtocolFeesCollector()
      .then(
        (collector) =>
          new Contract(
            collector,
            ["function getFlashLoanFeePercentage() view returns(uint256)"],
            this.provider
          )
      )
      .catch((err) => {
        this.collectorPromise = null;
        throw err;
      });
    return this.collectorPromise;
  }
  async terms(token, blockTag) {
    const collector = await this.collector();
    const erc20 = new Contract(
      address(token),
      ["function balanceOf(address) view returns(uint256)"],
      this.provider
    );
    const [percentage, liquidity] = await Promise.all([
      collector.getFlashLoanFeePercentage({ blockTag }),
      erc20.balanceOf(this.vault.address, { blockTag }),
    ]);
    const feePercentage = bn(percentage);
    return {
      source: "balancer",
      feePercentage,
      // Whole basis points, rounded up: only for prefilters and sizing seeds.
      premiumBps: Number(
        feePercentage.add(bn(10).pow(14)).sub(1).div(bn(10).pow(14))
      ),
      availableLiquidity: bn(liquidity),
    };
  }
  // The Vault's FixedPoint.mulUp.
  fee(amount, terms) {
    const product = bn(amount).mul(terms.feePercentage);
    return product.isZero() ? bn(0) : product.sub(1).div(ONE).add(1);
  }
}
module.exports = { BalancerV2 };
