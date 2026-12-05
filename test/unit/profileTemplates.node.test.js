// The shipped env templates are what operators copy. Each must resolve to a
// valid production profile, so a template edit cannot leave the documented
// PAPER setup refusing to start.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");
const { productionProfile } = require("../../server/config/productionProfile");

const root = path.join(__dirname, "../..");
const load = (...files) =>
  dotenv.parse(
    files.map((f) => fs.readFileSync(path.join(root, f), "utf8")).join("\n")
  );

test("arbitrage templates scan DAI, WETH and USDC with per-token limits", () => {
  for (const file of [
    "server/config/mainnet-paper.env.example",
    "server/config/production.env.example",
    ".env.example",
  ]) {
    const profile = productionProfile(load(file));
    assert.deepEqual(profile.borrowSymbols, ["DAI", "WETH", "USDC"], file);
    assert.equal(profile.borrowLimits.WETH.maxAmount, "15", file);
    assert.equal(profile.backrun.enabled, false, file);
    assert.deepEqual(profile.flashloanSources, ["balancer", "aave"], file);
    assert.equal(
      profile.balancerVault,
      "0xba12222222228d8ba445958a75a0704d566bf2c8",
      file
    );
    const curve = profile.routers.curve_3pool;
    assert.equal(
      curve.pool,
      "0xbebc44782c7db0a1a60cb6fe97d0b483032ff1c7",
      file
    );
    assert.equal(curve.router, curve.pool, file);
  }
});

test("the backrun PAPER template enables backruns on MEV-Share order flow", () => {
  const env = load(
    "server/config/mainnet-paper.env.example",
    "server/config/backrun-paper.env.example"
  );
  const profile = productionProfile(env);
  assert.equal(profile.paperOnly, true);
  assert.equal(profile.backrun.enabled, true);
  assert.equal(profile.backrun.orderflowSource, "mev_share");
  assert.equal(profile.backrun.fundingMode, "adaptive");
  assert.equal(new URL(profile.backrun.mevShareStreamUrl).protocol, "https:");
  assert.deepEqual(profile.borrowSymbols, ["DAI", "WETH", "USDC"]);
  assert.equal(env.PRIVATE_KEY, "");
});
