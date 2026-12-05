const test = require("node:test");
const assert = require("node:assert/strict");
const { utils } = require("ethers");
const { productionProfile } = require("../../server/config/productionProfile");
const { Coordinator } = require("../../server/bot/coordinator");
const { bn } = require("../../server/bot/units");

const MULTI = {
  PAPER_ONLY: "true",
  BORROW_TOKENS: "DAI,WETH,USDC",
  BORROW_MIN_PROFIT_DAI: "1",
  BORROW_MIN_AMOUNT_DAI: "1",
  BORROW_MAX_AMOUNT_DAI: "50000",
  BORROW_MIN_PROFIT_WETH: "0.0005",
  BORROW_MIN_AMOUNT_WETH: "0.01",
  BORROW_MAX_AMOUNT_WETH: "15",
  BORROW_MIN_PROFIT_USDC: "1",
  BORROW_MIN_AMOUNT_USDC: "1",
  BORROW_MAX_AMOUNT_USDC: "50000",
};

test("a single borrow token keeps the original global limits", () => {
  const profile = productionProfile({ PAPER_ONLY: "true" });
  assert.deepEqual(profile.borrowSymbols, ["DAI"]);
  assert.deepEqual(profile.borrowLimits, {
    DAI: { minProfit: "1", minAmount: "1", maxAmount: "50000" },
  });
  const legacy = productionProfile({
    PAPER_ONLY: "true",
    MIN_PROFIT_TOKEN: "2",
    MIN_PROFIT_DAI: "0.1",
    MIN_BORROW_AMOUNT: "5",
    MAX_BORROW_AMOUNT: "900",
  });
  // MIN_PROFIT_TOKEN still wins over the older MIN_PROFIT_DAI alias.
  assert.deepEqual(legacy.borrowLimits.DAI, {
    minProfit: "2",
    minAmount: "5",
    maxAmount: "900",
  });
  const own = productionProfile({
    PAPER_ONLY: "true",
    MIN_PROFIT_TOKEN: "2",
    BORROW_MIN_PROFIT_DAI: "3",
  });
  assert.equal(own.borrowLimits.DAI.minProfit, "3");
});

test("several borrow tokens need explicit limits for each token", () => {
  const profile = productionProfile(MULTI);
  assert.deepEqual(profile.borrowSymbols, ["DAI", "WETH", "USDC"]);
  assert.deepEqual(profile.borrowLimits.WETH, {
    minProfit: "0.0005",
    minAmount: "0.01",
    maxAmount: "15",
  });
  for (const key of [
    "BORROW_MIN_PROFIT_WETH",
    "BORROW_MIN_AMOUNT_USDC",
    "BORROW_MAX_AMOUNT_DAI",
  ]) {
    const env = { ...MULTI };
    delete env[key];
    // A global value must not silently stand in for a per-token limit.
    env.MIN_PROFIT_TOKEN = "1";
    env.MIN_BORROW_AMOUNT = "1";
    env.MAX_BORROW_AMOUNT = "50000";
    assert.throws(() => productionProfile(env), new RegExp(`${key} required`));
  }
  assert.throws(
    () => productionProfile({ ...MULTI, BORROW_MAX_AMOUNT_WETH: "-1" }),
    /BORROW_MAX_AMOUNT_WETH must be a positive decimal/
  );
  assert.throws(
    () => productionProfile({ ...MULTI, BORROW_MIN_AMOUNT_WETH: "20" }),
    /Borrow minimum exceeds maximum for WETH/
  );
  assert.throws(
    () => productionProfile({ ...MULTI, BORROW_TOKENS: "DAI,DAI" }),
    /Distinct borrow tokens required/
  );
  assert.throws(
    () => productionProfile({ ...MULTI, BORROW_TOKENS: "DAI,LINK" }),
    /Unknown\/unscanned token LINK/
  );
});

test("borrow limits are part of the profile fingerprint", () => {
  assert.notEqual(
    productionProfile(MULTI).fingerprint,
    productionProfile({ ...MULTI, BORROW_MIN_PROFIT_WETH: "0.001" }).fingerprint
  );
});

function coordinator(env, overrides = {}) {
  const profile = productionProfile(env);
  const decimals = { DAI: 18, WETH: 18, USDC: 6 };
  const bySymbol = Object.fromEntries(
    Object.keys(decimals).map((s) => [profile.tokens[s].toLowerCase(), s])
  );
  const c = Object.create(Coordinator.prototype);
  Object.assign(c, {
    profile,
    overrides,
    tokens: {
      parse: (token, value) =>
        utils.parseUnits(
          String(value),
          decimals[bySymbol[token.toLowerCase()]]
        ),
    },
  });
  return c;
}

test("the coordinator sizes and floors each borrow token by its own limits", () => {
  const c = coordinator(MULTI);
  const terms = { availableLiquidity: utils.parseUnits("1000000", 18) };
  const weth = c.bounds({ borrowToken: c.profile.tokens.WETH }, terms);
  assert.equal(weth.minInput.toString(), utils.parseEther("0.01").toString());
  assert.equal(weth.maxInput.toString(), utils.parseEther("15").toString());
  const usdc = c.bounds({ borrowToken: c.profile.tokens.USDC }, terms);
  assert.equal(usdc.minInput.toString(), "1000000");
  assert.equal(
    usdc.maxInput.toString(),
    utils.parseUnits("50000", 6).toString()
  );
  assert.equal(
    c.minimumProfit(c.profile.tokens.WETH).toString(),
    utils.parseEther("0.0005").toString()
  );
  assert.equal(c.minimumProfit(c.profile.tokens.USDC).toString(), "1000000");
  // Available flash liquidity still caps the size.
  const thin = c.bounds(
    { borrowToken: c.profile.tokens.WETH },
    { availableLiquidity: utils.parseEther("2") }
  );
  assert.equal(thin.maxInput.toString(), utils.parseEther("2").toString());
  assert.throws(
    () => c.limits(c.profile.tokens.WBTC),
    /Unconfigured borrow token/
  );
});

test("dashboard borrow amounts apply only with a single borrow token", () => {
  const overrides = { minBorrowAmount: "100", maxBorrowAmount: "500" };
  const terms = { availableLiquidity: bn(10).pow(30) };
  const multi = coordinator(MULTI, overrides);
  const weth = multi.bounds({ borrowToken: multi.profile.tokens.WETH }, terms);
  assert.equal(weth.minInput.toString(), utils.parseEther("0.01").toString());
  assert.equal(weth.maxInput.toString(), utils.parseEther("15").toString());
  const single = coordinator({ PAPER_ONLY: "true" }, overrides);
  const dai = single.bounds({ borrowToken: single.profile.tokens.DAI }, terms);
  assert.equal(dai.minInput.toString(), utils.parseEther("100").toString());
  assert.equal(dai.maxInput.toString(), utils.parseEther("500").toString());
  // An override can narrow the configured maximum, never raise it.
  const wide = coordinator(
    { PAPER_ONLY: "true", MAX_BORROW_AMOUNT: "200" },
    { maxBorrowAmount: "500" }
  );
  assert.equal(
    wide
      .bounds({ borrowToken: wide.profile.tokens.DAI }, terms)
      .maxInput.toString(),
    utils.parseEther("200").toString()
  );
});
