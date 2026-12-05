// Flash-loan source choice: Balancer Vault terms, the Vault's fee rounding,
// and the choice between Balancer and Aave for one borrow.
const test = require("node:test");
const assert = require("node:assert/strict");
const { utils } = require("ethers");
const { bn } = require("../../server/bot/units");
const { BalancerV2 } = require("../../server/flashloan/balancerV2");
const { AaveV2 } = require("../../server/flashloan/aaveV2");
const {
  FlashloanSources,
  executorBalancerVault,
} = require("../../server/flashloan/sources");
const { productionProfile } = require("../../server/config/productionProfile");

const VAULT = "0xBA12222222228d8Ba445958a75a0704d566BF2C8",
  COLLECTOR = "0x" + "c0".repeat(20),
  TOKEN = "0x" + "11".repeat(20);

// A node that answers the three reads the Balancer terms make.
function node({ percentage, liquidity }) {
  const iface = new utils.Interface([
    "function getProtocolFeesCollector() view returns(address)",
    "function getFlashLoanFeePercentage() view returns(uint256)",
    "function balanceOf(address) view returns(uint256)",
  ]);
  const reads = [];
  return {
    reads,
    _isProvider: true,
    resolveName: async (a) => a,
    getNetwork: async () => ({ chainId: 1 }),
    call: async (tx, blockTag) => {
      const { name, args } = iface.parseTransaction({ data: tx.data });
      reads.push({ name, to: tx.to.toLowerCase(), blockTag });
      if (name === "getProtocolFeesCollector")
        return iface.encodeFunctionResult(name, [COLLECTOR]);
      if (name === "getFlashLoanFeePercentage")
        return iface.encodeFunctionResult(name, [percentage]);
      assert.equal(args[0].toLowerCase(), VAULT.toLowerCase());
      return iface.encodeFunctionResult(name, [liquidity]);
    },
  };
}

test("Balancer terms read the fee from the Vault's collector and the liquidity from the Vault's balance", async () => {
  const provider = node({ percentage: bn(10).pow(14).mul(5), liquidity: 1000 });
  const balancer = new BalancerV2(provider, { vault: VAULT });
  const terms = await balancer.terms(TOKEN, 7);
  assert.equal(terms.source, "balancer");
  assert.equal(terms.premiumBps, 5);
  assert.equal(terms.availableLiquidity.toString(), "1000");
  assert.equal(terms.feePercentage.toString(), "500000000000000");
  for (const r of provider.reads.filter(
    (r) => r.name !== "getProtocolFeesCollector"
  ))
    assert.equal(r.blockTag, 7);
  assert.equal(
    provider.reads.find((r) => r.name === "getFlashLoanFeePercentage").to,
    COLLECTOR
  );
  // The collector never changes, so it is read once.
  await balancer.terms(TOKEN, 8);
  assert.equal(
    provider.reads.filter((r) => r.name === "getProtocolFeesCollector").length,
    1
  );
  // The basis-point view rounds up, so a prefilter never understates the fee.
  const above = await new BalancerV2(
    node({ percentage: bn(10).pow(14).mul(5).add(1), liquidity: 1 }),
    { vault: VAULT }
  ).terms(TOKEN, 7);
  assert.equal(above.premiumBps, 6);
});

test("the Balancer fee rounds up like the Vault, and is zero at a zero percentage", () => {
  const balancer = new BalancerV2(node({}), { vault: VAULT });
  const fee = (amount, pct) =>
    balancer.fee(amount, { feePercentage: bn(pct) }).toString();
  assert.equal(fee(1, 1), "1");
  assert.equal(fee(bn(10).pow(18), 1), "1");
  assert.equal(fee(0, 5), "0");
  assert.equal(fee(bn(10).pow(20), 0), "0");
  assert.equal(fee(bn(10).pow(20), "333333333333333"), "33333333333333300");
  assert.equal(
    fee(bn(10).pow(18).add(1), "500000000000000"),
    "500000000000001"
  );
});

test("the Aave fee accepts terms or a premium in basis points", () => {
  const aave = Object.create(AaveV2.prototype);
  assert.equal(aave.fee(10000, 9).toString(), "9");
  assert.equal(aave.fee(10000, { premiumBps: 9 }).toString(), "9");
  assert.equal(
    aave.fee(5000, { source: "aave", premiumBps: 9 }).toString(),
    "5"
  );
});

function sources(options, names = ["balancer", "aave"]) {
  const s = Object.create(FlashloanSources.prototype);
  s.lenders = names.map((name) => ({
    name,
    lender: {
      terms: async () => {
        const o = options[name];
        if (o instanceof Error) throw o;
        return o;
      },
      fee: (amount, terms) =>
        name === "balancer"
          ? BalancerV2.prototype.fee(amount, terms)
          : AaveV2.prototype.fee(amount, terms),
    },
  }));
  return s;
}
const balancerTerms = (liquidity, pct = 0) => ({
  feePercentage: bn(pct),
  premiumBps: 0,
  availableLiquidity: bn(liquidity),
});
const aaveTerms = (liquidity) => ({
  premiumBps: 9,
  availableLiquidity: bn(liquidity),
});

test("the cheapest source that can lend the whole cap is chosen", async () => {
  const s = sources({
    balancer: balancerTerms(10_000),
    aave: aaveTerms(1_000_000),
  });
  const terms = await s.terms(TOKEN, 1, { maxInput: bn(5000) });
  assert.equal(terms.source, "balancer");
  assert.equal(s.fee(bn(5000), terms).toString(), "0");
  // A Balancer fee above Aave's premium loses.
  const dearer = sources({
    balancer: balancerTerms(10_000, bn(10).pow(16)),
    aave: aaveTerms(1_000_000),
  });
  assert.equal(
    (await dearer.terms(TOKEN, 1, { maxInput: bn(5000) })).source,
    "aave"
  );
  // At the same fee the configured order decides.
  const tie = sources(
    {
      balancer: balancerTerms(10_000, bn(10).pow(14).mul(9)),
      aave: aaveTerms(1_000_000),
    },
    ["aave", "balancer"]
  );
  assert.equal(
    (await tie.terms(TOKEN, 1, { maxInput: bn(5000) })).source,
    "aave"
  );
});

test("a source that holds less than the cap loses to one that holds all of it", async () => {
  const s = sources({
    balancer: balancerTerms(4000),
    aave: aaveTerms(1_000_000),
  });
  assert.equal(
    (await s.terms(TOKEN, 1, { maxInput: bn(5000) })).source,
    "aave"
  );
  // When neither covers the cap, the larger lender is chosen.
  const thin = sources({
    balancer: balancerTerms(4000),
    aave: aaveTerms(3000),
  });
  assert.equal(
    (await thin.terms(TOKEN, 1, { maxInput: bn(5000) })).source,
    "balancer"
  );
});

test("a source that cannot lend drops out, and only all failing is an error", async () => {
  const s = sources({
    balancer: balancerTerms(10_000),
    aave: new Error("Aave reserve inactive"),
  });
  assert.equal(
    (await s.terms(TOKEN, 1, { maxInput: bn(5000) })).source,
    "balancer"
  );
  const none = sources({
    balancer: new Error("Vault read failed"),
    aave: new Error("Aave reserve inactive"),
  });
  await assert.rejects(
    none.terms(TOKEN, 1, { maxInput: bn(1) }),
    /Vault read failed/
  );
  const aaveOnly = sources({ aave: aaveTerms(10) }, ["aave"]);
  assert.equal(
    (await aaveOnly.terms(TOKEN, 1, { maxInput: bn(5) })).source,
    "aave"
  );
});

test("the profile borrows from Balancer and Aave by default, and an executor is deployed to match", () => {
  const profile = productionProfile({});
  assert.deepEqual(profile.flashloanSources, ["balancer", "aave"]);
  assert.equal(profile.balancerVault, VAULT.toLowerCase());
  assert.equal(executorBalancerVault(profile), profile.balancerVault);
  const aave = productionProfile({ FLASHLOAN_SOURCES: "aave" });
  assert.deepEqual(aave.flashloanSources, ["aave"]);
  assert.equal(executorBalancerVault(aave), "0x" + "0".repeat(40));
  assert.notEqual(aave.fingerprint, profile.fingerprint);
  assert.throws(
    () => productionProfile({ FLASHLOAN_SOURCES: "aave,aave" }),
    /distinct/
  );
  assert.throws(
    () => productionProfile({ FLASHLOAN_SOURCES: "dydx" }),
    /Unknown flash-loan source/
  );
  assert.throws(
    () => productionProfile({ FLASHLOAN_SOURCES: " " }),
    /distinct/
  );
});
