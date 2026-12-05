// Curve 3pool in the scanner: pairwise views of one pool, exact get_dy
// quotes, probe-based marginal rates and the executor step they build.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { utils } = require("ethers");
const { bn, address } = require("../../server/bot/units");
const { CurveAdapter } = require("../../server/dex/curve");
const { TokenRegistry } = require("../../server/market/tokenRegistry");
const {
  PoolRegistry,
  edge,
  poolKey,
} = require("../../server/market/poolRegistry");
const { PoolStateCache } = require("../../server/market/poolStateCache");
const {
  CandidateIndex,
  marginalRate,
} = require("../../server/bot/opportunityEngine");
const { QuoteEngine } = require("../../server/bot/quoteEngine");
const { sizingSeed } = require("../../server/bot/tradeSizer");
const { startupChecks } = require("../../server/bot/readiness");
const { productionProfile } = require("../../server/config/productionProfile");
const { StatePredictor } = require("../../server/backrun/statePredictor");
const { decodeTriggerHint } = require("../../server/backrun/triggerDecoder");

const a = (n) => `0x${n.toString(16).padStart(40, "0")}`;
// Coin order is the pool's (DAI, USDC, USDT); addresses deliberately do not
// sort in that order, so views must reorder to token0 < token1.
const DAI = a(0x30),
  USDC = a(0x10),
  USDT = a(0x20),
  WETH = a(0x40),
  POOL = a(0x99),
  V2 = a(0x77);
const COINS = [DAI, USDC, USDT];
const RATE = 10004; // get_dy pays 1.0004 per unit of input, fee included

// A node holding one Curve pool with fixed balances and a flat get_dy rate.
const BALANCES = ["5000000", "4000000", "3000000"].map((x) =>
  utils.parseEther(x)
);
function node({ coins = COINS, balances = BALANCES } = {}) {
  const iface = new utils.Interface([
    "function coins(uint256) view returns(address)",
    "function balances(uint256) view returns(uint256)",
    "function get_dy(int128,int128,uint256) view returns(uint256)",
  ]);
  const calls = [];
  return {
    calls,
    _isProvider: true,
    resolveName: async (x) => x,
    getNetwork: async () => ({ chainId: 1 }),
    call: async (tx, blockTag) => {
      assert.equal(tx.to.toLowerCase(), POOL);
      const { name, args } = iface.parseTransaction({ data: tx.data });
      calls.push({ name, args: args.map(String), blockTag });
      if (name === "coins")
        return iface.encodeFunctionResult(name, [coins[args[0]]]);
      if (name === "balances")
        return iface.encodeFunctionResult(name, [balances[args[0]]]);
      return iface.encodeFunctionResult(name, [
        bn(args[2]).mul(RATE).div(10000),
      ]);
    },
  };
}
const config = { kind: "curve", pool: POOL, router: POOL, coins: COINS };
function tokens() {
  const t = new TokenRegistry(null, 1);
  for (const [symbol, addr] of [
    ["DAI", DAI],
    ["USDC", USDC],
    ["USDT", USDT],
    ["WETH", WETH],
  ])
    t.register({ symbol, address: addr, decimals: 18 });
  return t;
}

test("one Curve pool becomes one registry view per pair of scanned coins", async () => {
  const provider = node(),
    curve = new CurveAdapter(provider, config);
  const views = await curve.discoverPools([DAI, USDC, USDT, WETH], 7);
  assert.equal(views.length, 3);
  const registry = new PoolRegistry(tokens());
  for (const view of views) registry.add(view);
  assert.equal(registry.values().length, 3);
  for (const view of registry.values()) {
    assert.equal(view.protocolVersion, "curve");
    assert.equal(view.poolAddress, POOL);
    assert.ok(view.token0 < view.token1);
    assert.equal(COINS[view.coinIndex0], view.token0);
    assert.equal(COINS[view.coinIndex1], view.token1);
    assert.equal(view.stateBlock, 7);
  }
  // Only scanned coins form views.
  assert.equal((await curve.discoverPools([DAI, USDC, WETH], 7)).length, 1);
  // The coins are checked once, not on every read.
  assert.equal(provider.calls.filter((c) => c.name === "coins").length, 3);
});

test("a view's edges carry the coin indices and probe rate for their direction", async () => {
  const curve = new CurveAdapter(node(), config);
  const registry = new PoolRegistry(tokens());
  for (const view of await curve.discoverPools([DAI, USDC, USDT], 7))
    registry.add(view);
  const view = registry
    .values()
    .find(
      (p) =>
        [p.token0, p.token1].includes(DAI) &&
        [p.token0, p.token1].includes(USDT)
    );
  for (const [tokenIn, tokenOut] of [
    [DAI, USDT],
    [USDT, DAI],
  ]) {
    const leg = edge(view, tokenIn);
    assert.equal(leg.tokenOut, tokenOut);
    assert.equal(COINS[leg.curveIndexIn], tokenIn);
    assert.equal(COINS[leg.curveIndexOut], tokenOut);
    // The probe is a millionth of the input coin's balance.
    assert.equal(
      leg.probeIn.toString(),
      BALANCES[leg.curveIndexIn].div(1_000_000).toString()
    );
    const r = marginalRate(leg);
    assert.equal(r.numerator.mul(10000).div(r.denominator).toNumber(), RATE);
  }
  // A view without state cannot seed sizing; the exact search runs without it.
  assert.throws(
    () =>
      sizingSeed({ legs: [{ ...edge(view, DAI), probeIn: bn(0) }] }, bn(1), 0),
    /Curve/
  );
});

test("quotes are the pool's get_dy at the quoted block, and steps target the pool by coin index", async () => {
  const provider = node(),
    curve = new CurveAdapter(provider, config);
  const registry = new PoolRegistry(tokens());
  for (const view of await curve.discoverPools([DAI, USDC], 9))
    registry.add(view);
  const leg = edge(registry.values()[0], USDC);
  provider.calls.length = 0;
  const out = await curve.quoteExactInput(leg, bn(10).pow(20), 9);
  assert.equal(out.toString(), bn(10).pow(20).mul(RATE).div(10000).toString());
  assert.deepEqual(provider.calls.at(-1), {
    name: "get_dy",
    args: ["1", "0", String(bn(10).pow(20))],
    blockTag: 9,
  });
  const step = curve.buildSwapStep(leg, out, 30);
  assert.equal(step.dexType, 4);
  assert.equal(step.router, POOL);
  assert.deepEqual([step.curveIndexIn, step.curveIndexOut], [1, 0]);
  assert.deepEqual(step.v2Path, []);
  assert.equal(
    step.minAmountOut.toString(),
    out.mul(9970).div(10000).toString()
  );
  await assert.rejects(curve.quoteExactOutput(leg, 1, 9), /no exact-output/);
  // A leg whose indices do not match the pool's coins is refused.
  await assert.rejects(
    curve.quoteExactInput({ ...leg, curveIndexIn: 2 }, 1, 9),
    /indices mismatch/
  );
  const wrong = new CurveAdapter(node({ coins: [DAI, USDT, USDC] }), config);
  await assert.rejects(wrong.discoverPools([DAI, USDC], 9), /coin mismatch/);
});

test("a Curve view joins two-leg routes with other venues but never twice in one route", async () => {
  const t = tokens(),
    registry = new PoolRegistry(t);
  const curve = new CurveAdapter(node(), config);
  for (const view of await curve.discoverPools([DAI, USDC, USDT], 1))
    registry.add(view);
  // The V2 pool pays about 1.007 DAI per USDC after its fee, so DAI -> USDC
  // on Curve (1.0004) and back on V2 gains, and the reverse loses.
  const [token0, token1] = [USDC, DAI].sort();
  registry.add({
    dex: "uniswap_v2",
    poolAddress: V2,
    router: a(0x55),
    factory: a(0x56),
    token0,
    token1,
    reserve0: utils.parseEther("1000000"),
    reserve1: utils.parseEther("1010000"),
    stateBlock: 1,
  });
  const index = new CandidateIndex();
  const routes = index.candidates(registry, [DAI], 1, new Set([POOL, V2]));
  assert.ok(routes.length > 0);
  for (const route of routes) {
    assert.equal(
      new Set(route.legs.map((l) => l.poolAddress)).size,
      route.legs.length
    );
    for (const leg of route.legs)
      assert.ok(registry.values().some((p) => poolKey(p) === poolKey(leg)));
  }
  const best = routes[0];
  assert.deepEqual(
    best.legs.map((l) => l.dex),
    ["curve_3pool", "uniswap_v2"]
  );
  assert.ok(best.spreadPpm.gt(0));
  assert.ok(
    !routes.some((r) => r.legs[0].dex === "uniswap_v2" && r.legs.length === 2)
  );
  // The exact quote of the whole route uses get_dy for the Curve leg.
  const quoter = new QuoteEngine({
    curve_3pool: curve,
    uniswap_v2: {
      quoteExactInput: async (leg, amount) =>
        bn(amount)
          .mul(997)
          .mul(leg.reserveOut)
          .div(bn(leg.reserveIn).mul(1000).add(bn(amount).mul(997))),
      buildSwapStep: () => ({ dexType: 0 }),
    },
  });
  const quote = await quoter.quoteRoute(best, utils.parseEther("100"), 1);
  const data = quoter.buildData(quote, 1, 30);
  assert.equal(data.steps[0].dexType, 4);
  assert.equal(data.steps[0].router, POOL);
  assert.deepEqual(
    [data.steps[0].curveIndexIn, data.steps[0].curveIndexOut],
    [0, 1]
  );
  assert.ok(quote.expectedFinalAmount.gt(utils.parseEther("100")));
  // Sizing starts from a reserve-math seed, not the minimum size: a profitable
  // amount between the gains at a tenth and at ten times it.
  const cap = utils.parseEther("1000000");
  const seed = bn(sizingSeed(best, cap, 0));
  const gain = async (x) =>
    (await quoter.quoteRoute(best, x, 1)).expectedFinalAmount.sub(x);
  assert.ok(seed.gt(utils.parseEther("100")) && seed.lt(cap));
  const atSeed = await gain(seed);
  assert.ok(atSeed.gt(await gain(seed.div(10))));
  assert.ok(atSeed.gt(await gain(seed.mul(10))));
});

test("pool topology with Curve views survives a restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curve-topology-"));
  try {
    const file = path.join(dir, "topology.json"),
      t = tokens(),
      provider = node();
    const profile = {
      fingerprint: "fp",
      poolDiscoveryIntervalBlocks: 300,
      routers: { curve_3pool: config },
    };
    const cache = new PoolStateCache({
      provider,
      tokens: t,
      profile,
      file,
      adapters: {},
    });
    const registry = new PoolRegistry(t);
    for (const view of await new CurveAdapter(provider, config).discoverPools(
      [DAI, USDC, USDT],
      5
    ))
      registry.add(view);
    cache.saveTopology(registry, { number: 5 });
    const loaded = cache.loadTopology({ number: 6 });
    assert.ok(loaded);
    assert.deepEqual(
      loaded
        .values()
        .map((p) => [p.coinIndex0, p.coinIndex1])
        .sort(),
      registry
        .values()
        .map((p) => [p.coinIndex0, p.coinIndex1])
        .sort()
    );
    // A saved view for a different pool is not trusted.
    const other = {
      ...profile,
      routers: { curve_3pool: { ...config, router: a(0x98), pool: a(0x98) } },
    };
    assert.equal(
      new PoolStateCache({
        provider,
        tokens: t,
        profile: other,
        file,
        adapters: {},
      }).loadTopology({ number: 6 }),
      null
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the profile scans the 3pool by default and readiness checks its coins, not a factory", async () => {
  const profile = productionProfile({});
  const pool = profile.routers.curve_3pool;
  assert.equal(pool.kind, "curve");
  assert.equal(
    pool.pool,
    address("0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7")
  );
  assert.equal(pool.router, pool.pool);
  assert.deepEqual(
    pool.coins,
    ["DAI", "USDC", "USDT"].map((s) => address(profile.tokens[s]))
  );
  assert.equal(
    productionProfile({ SCAN_CURVE_3POOL: "false" }).routers.curve_3pool,
    undefined
  );
  assert.throws(
    () => productionProfile({ SCAN_CURVE_3POOL: "yes" }),
    /SCAN_CURVE_3POOL/
  );

  const check = async (coins) => {
    const report = await startupChecks({
      provider: { ...node({ coins }), getCode: async () => "0x60" },
      contract: {},
      profile: { chainId: 1, routers: { curve_3pool: config } },
      requireSignerGas: false,
    });
    return report.checks.find((c) => c.name === "curve_3pool");
  };
  assert.equal((await check(COINS)).passed, true);
  assert.equal((await check([DAI, USDT, USDC])).passed, false);
});

test("a trigger that moves the pool gives each Curve view the post-trigger state of its own coins", async () => {
  const t = tokens(),
    registry = new PoolRegistry(t);
  for (const view of await new CurveAdapter(node(), config).discoverPools(
    [DAI, USDC, USDT],
    1
  ))
    registry.add(view);
  const after = ["5100000", "3900000", "3000000"].map((x) =>
    utils.parseEther(x)
  );
  const backend = {
    provider: node({ balances: after }),
    exclusive: (work) => work(),
    applyTrigger: async () => ({
      block: { number: 2 },
      header: {},
      triggerReceipt: { gasUsed: 1, logs: [{ address: POOL }] },
    }),
  };
  const mainnet = productionProfile({});
  const profile = {
    ...mainnet,
    routers: { ...mainnet.routers, curve_3pool: config },
  };
  const predictor = new StatePredictor({ backend, profile, tokens: t });
  const views = await predictor.withContext(
    {
      trigger: { hash: "0x01", rawTx: "0x02" },
      registry,
      block: { number: 1, hash: "0x03" },
    },
    async (context) => {
      assert.deepEqual([...context.changedPools], [POOL]);
      return context.registry.values();
    }
  );
  assert.equal(views.length, 3);
  for (const view of views) {
    assert.equal(view.reserve0.toString(), after[view.coinIndex0].toString());
    assert.equal(view.reserve1.toString(), after[view.coinIndex1].toString());
    assert.equal(
      view.probe01In.toString(),
      after[view.coinIndex0].div(1_000_000).toString()
    );
  }
});

test("a MEV-Share hint that moves a tracked Curve pool is rejected, not predicted on stale state", async () => {
  const registry = new PoolRegistry(tokens());
  for (const view of await new CurveAdapter(node(), config).discoverPools(
    [DAI, USDC, USDT],
    1
  ))
    registry.add(view);
  const exchange = utils.id(
    "TokenExchange(address,int128,uint256,int128,uint256)"
  );
  const hint = decodeTriggerHint(
    {
      hash: "0xabc",
      logs: [{ address: POOL, topics: [exchange], data: "0x01" }],
    },
    registry
  );
  assert.equal(hint.usable, false);
  assert.equal(hint.reason, "mev_share_curve_pool_touched");
});
