const { AaveV2 } = require("./aaveV2");
const { BalancerV2 } = require("./balancerV2");
const { constants } = require("ethers");
const { bn } = require("../bot/units");

const SOURCES = ["balancer", "aave"];

// The flash-loan sources the executor can borrow from, and the choice
// between them for one borrow token at one block. Every terms object carries
// its source, so the fee and the executor entry point follow from it.
class FlashloanSources {
  constructor(provider, profile) {
    const names = profile.flashloanSources || ["aave"];
    this.lenders = names.map((name) => {
      if (name === "aave")
        return {
          name,
          lender: new AaveV2(provider, profile.flashloanProvider),
        };
      if (name === "balancer")
        return {
          name,
          lender: new BalancerV2(provider, { vault: profile.balancerVault }),
        };
      throw new Error(`Unknown flash-loan source ${name}`);
    });
  }
  // Terms from every source that can lend the token at this block. A source
  // that cannot (inactive reserve, failed read) drops out; if none can, the
  // first failure is reported.
  async options(token, blockTag) {
    const settled = await Promise.allSettled(
      this.lenders.map(({ lender }) => lender.terms(token, blockTag))
    );
    const options = [];
    settled.forEach((r, i) => {
      if (r.status === "fulfilled")
        options.push({ source: this.lenders[i].name, ...r.value });
    });
    if (!options.length) throw settled[0].reason;
    return options;
  }
  // The source for a borrow of up to maxInput. The sizer needs one fee
  // schedule per route, so one source is chosen before sizing: the one that
  // can lend the most of maxInput, then the cheapest at that amount, then the
  // earlier in the configured order. A cheaper source holding less than
  // maxInput loses to one that holds all of it.
  async terms(token, blockTag, { maxInput } = {}) {
    return choose(await this.options(token, blockTag), {
      maxInput,
      fee: (amount, terms) => this.fee(amount, terms),
    });
  }
  fee(amount, terms) {
    if (terms?.source === "balancer")
      return this.lenders
        .find((l) => l.name === "balancer")
        .lender.fee(amount, terms);
    return AaveV2.prototype.fee(amount, terms);
  }
}

function choose(options, { maxInput, fee }) {
  const ceiling = (o) =>
    maxInput && bn(o.availableLiquidity).gt(maxInput)
      ? bn(maxInput)
      : bn(o.availableLiquidity);
  const ranked = options
    .map((o, order) => ({ o, order, size: ceiling(o) }))
    .sort((a, b) => {
      if (!a.size.eq(b.size)) return a.size.gt(b.size) ? -1 : 1;
      if (a.size.gt(0)) {
        const fa = fee(a.size, a.o),
          fb = fee(b.size, b.o);
        if (!fa.eq(fb)) return fa.lt(fb) ? -1 : 1;
      }
      return a.order - b.order;
    });
  return ranked[0].o;
}

// The Vault an executor for this profile is deployed with: zero when the
// profile does not borrow from Balancer, which disables that entry point.
function executorBalancerVault(profile) {
  return profile.flashloanSources?.includes("balancer")
    ? profile.balancerVault
    : constants.AddressZero;
}

module.exports = { FlashloanSources, choose, executorBalancerVault, SOURCES };
