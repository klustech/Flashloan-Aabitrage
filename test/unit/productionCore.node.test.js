const test = require("node:test");
const assert = require("node:assert/strict");
const { utils } = require("ethers");
const { bn } = require("../../server/bot/units");
const { TokenRegistry } = require("../../server/market/tokenRegistry");
const { PoolRegistry } = require("../../server/market/poolRegistry");
const {
  scanTwoLeg,
  scanTriangles,
} = require("../../server/scripts/crossDexScanner");
const { QuoteEngine } = require("../../server/bot/quoteEngine");
const { profitability } = require("../../server/bot/profitabilityEngine");
const { sizeTrade } = require("../../server/bot/tradeSizer");
const { builderTip } = require("../../server/execution/builderTip");
const {
  validateBundleSimulation,
} = require("../../server/execution/flashbots");
const { TradingStateMachine } = require("../../server/bot/stateMachine");
const { TradeLedger } = require("../../server/bot/tradeLedger");
const { Coordinator } = require("../../server/bot/coordinator");
const { executionGuard } = require("../../server/risk/executionGuard");
const { buildReport } = require("../../scripts/commissioning-report");
const { ExecutionEngine } = require("../../server/bot/executionEngine");
const { accountReceipt } = require("../../server/bot/receiptAccounting");
const A = "0x0000000000000000000000000000000000000001",
  B = "0x0000000000000000000000000000000000000002",
  C = "0x0000000000000000000000000000000000000003";
const pool = (i) => `0x${String(i).padStart(40, "0")}`;
function fixture() {
  const tokens = new TokenRegistry(null, 1);
  tokens.register({ address: A, symbol: "USDC", decimals: 6 });
  tokens.register({ address: B, symbol: "WETH", decimals: 18 });
  tokens.register({ address: C, symbol: "WBTC", decimals: 8 });
  const registry = new PoolRegistry(tokens);
  registry.add({
    dex: "uniswap_v2",
    poolAddress: pool(10),
    router: pool(11),
    token0: A,
    token1: B,
    reserve0: bn(1000000),
    reserve1: utils.parseEther("1"),
    stateBlock: 100,
    stateTimestamp: Date.now(),
  });
  registry.add({
    dex: "sushiswap_v2",
    poolAddress: pool(12),
    router: pool(13),
    token0: A,
    token1: B,
    reserve0: bn(1100000),
    reserve1: utils.parseEther("1"),
    stateBlock: 100,
    stateTimestamp: Date.now(),
  });
  return { tokens, registry };
}
test("token-specific units support USDC/WETH/WBTC and reject unknown metadata", () => {
  const { tokens } = fixture();
  assert.equal(tokens.parse(A, "1.25").toString(), "1250000");
  assert.equal(tokens.parse(C, "1").toString(), "100000000");
  assert.equal(tokens.format(B, utils.parseEther("2")), "2.0");
  assert.throws(() => tokens.get(pool(99)), /Missing token/);
});
test("parallel markets produce both directed two-pool cycles and preserve identities", () => {
  const { registry } = fixture();
  const candidates = scanTwoLeg(registry.edges(), [A, B], 100);
  assert.equal(candidates.length, 4);
  for (const r of candidates) {
    assert.notEqual(r.legs[0].poolAddress, r.legs[1].poolAddress);
    assert.equal(r.legs[0].tokenIn, r.legs[1].tokenOut);
    assert.equal(r.legs[0].tokenInDecimals, r.legs[1].tokenOutDecimals);
  }
  assert.equal(new Set(candidates.map((r) => r.id)).size, 4);
});
test("triangles retain each market and never reuse a pool", () => {
  const { registry } = fixture();
  registry.add({
    dex: "uniswap_v2",
    poolAddress: pool(14),
    router: pool(11),
    token0: B,
    token1: C,
    reserve0: bn(100),
    reserve1: bn(100),
  });
  registry.add({
    dex: "sushiswap_v2",
    poolAddress: pool(15),
    router: pool(13),
    token0: C,
    token1: A,
    reserve0: bn(100),
    reserve1: bn(100),
  });
  const routes = scanTriangles(registry.edges(), [A], 100);
  assert.equal(routes.length, 4);
  assert.ok(
    routes.every((r) => new Set(r.legs.map((l) => l.poolAddress)).size === 3)
  );
});
test("executable DEX quotes are not charged pool fees twice", async () => {
  const { registry } = fixture(),
    route = scanTwoLeg(registry.edges(), [A], 100)[0];
  const seen = [];
  const adapter = {
    quoteExactInput: async (l, a, b) => {
      seen.push([l.poolAddress, b]);
      return bn(a).mul(110).div(100);
    },
  };
  const quote = await new QuoteEngine({
    uniswap_v2: adapter,
    sushiswap_v2: adapter,
  }).quoteRoute(route, 1000000, 100);
  assert.equal(quote.expectedFinalAmount.toString(), "1210000");
  assert.deepEqual(
    seen.map((s) => s[0]),
    route.legs.map((l) => l.poolAddress)
  );
});
test("quote engine refuses broken continuity and repeated pools", async () => {
  const { registry } = fixture(),
    route = scanTwoLeg(registry.edges(), [A], 100)[0],
    engine = new QuoteEngine({
      uniswap_v2: { quoteExactInput: async () => bn(100) },
      sushiswap_v2: { quoteExactInput: async () => bn(100) },
    });
  await assert.rejects(
    engine.quoteRoute(
      { ...route, legs: [route.legs[0], { ...route.legs[1], tokenIn: C }] },
      100,
      100
    ),
    /continuity/
  );
});
test("profitability uses principal, premium, gas and builder exactly once", () => {
  const p = profitability({
    borrowToken: A,
    borrowAmount: 1000,
    expectedFinalAmount: 1200,
    flashloanFee: 10,
    estimatedGasUnits: 100,
    gasCostNative: 1,
    gasCostBorrowToken: 20,
    builderPaymentNative: 1,
    builderPaymentBorrowToken: 30,
    minimumRequiredProfit: 140,
  });
  assert.equal(p.expectedNetProfit.toString(), "140");
  assert.equal(p.profitable, true);
});
test("sizing maximizes net economics and respects base-unit bounds", async () => {
  const { registry } = fixture(),
    route = scanTwoLeg(registry.edges(), [A], 100)[0];
  const best = await sizeTrade({
    route,
    minInput: 1,
    maxInput: 1000,
    premiumBps: 9,
    evaluate: async (x) => ({
      quote: { borrowAmount: x },
      economics: { expectedNetProfit: bn(10000).sub(x.sub(400).pow(2)) },
    }),
  });
  assert.ok(best.quote.borrowAmount.sub(400).abs().lte(10));
});
test("builder budget is native-denominated and cannot exceed configured share", () => {
  const tip = builderTip({
    profitNativeWei: utils.parseEther("0.01"),
    baseFeePerGas: utils.parseUnits("10", "gwei"),
    gasLimit: 500000,
    maxBuilderShareBps: 1500,
    maxPriorityFeePerGas: utils.parseUnits("5", "gwei"),
  });
  assert.ok(tip.builderPaymentNativeWei.lte(utils.parseEther("0.0015")));
  assert.equal(
    tip.baseFeePerGas.toString(),
    utils.parseUnits("11.25", "gwei").toString()
  );
});
const signedTx = "0x123456",
  validSimulation = () => ({
    stateBlockNumber: 100,
    totalGasUsed: 400000,
    results: [
      {
        txHash: utils.keccak256(signedTx),
        gasUsed: 400000,
        ethSentToCoinbase: "0",
      },
    ],
  });
test("bundle validation accepts only matching state, transaction, gas and coinbase accounting", () => {
  assert.equal(
    validateBundleSimulation(validSimulation(), {
      signedTx,
      stateBlock: 100,
      maxGasUnits: 500000,
    }).gasUsed.toString(),
    "400000"
  );
  for (const mutate of [
    (s) => (s.results[0].error = "revert"),
    (s) => (s.stateBlockNumber = 99),
    (s) => (s.results[0].txHash = "0x00"),
    (s) => (s.results[0].ethSentToCoinbase = "1"),
    (s) => (s.totalGasUsed = 1),
  ]) {
    const s = validSimulation();
    mutate(s);
    assert.throws(() =>
      validateBundleSimulation(s, {
        signedTx,
        stateBlock: 100,
        maxGasUnits: 500000,
      })
    );
  }
});
test("default STOPPED/PAPER cannot sign; live arming expires and pause invalidates revisions", () => {
  const state = new TradingStateMachine();
  assert.equal(state.canSign(), false);
  state.paper();
  assert.throws(() => state.live(), /expired/);
  assert.throws(
    () => state.arm({ ready: false, errors: ["fork proof"] }),
    /fork proof/
  );
  state.arm({ ready: true });
  state.live();
  const rev = state.revision;
  assert.equal(state.canSign(rev), true);
  state.pause();
  assert.equal(state.canSign(rev), false);
  assert.throws(() => state.live());
});
test("ledger persists lifecycle without counting predictions as realized profit", async () => {
  const ledger = new TradeLedger({ file: null });
  await ledger.write({
    id: "one",
    mode: "PAPER",
    status: "DISCOVERED",
    borrowToken: A,
    token: { decimals: 6 },
    economics: { expectedNetProfit: "10" },
  });
  await ledger.write({ id: "one", status: "SIMULATED" });
  assert.equal(ledger.summary().tokens[A].realizedNet, "0");
  assert.equal(ledger.summary().tokens[A].expectedPaperNet, "10");
  await assert.rejects(
    ledger.write({ id: "one", status: "INCLUDED" }),
    /lifecycle/
  );
});
test("risk guard refuses stale quotes and unprofitable economics", () => {
  const { registry } = fixture(),
    route = scanTwoLeg(registry.edges(), [A], 100)[0],
    quote = { stateBlock: 100, quotedAt: Date.now() },
    economics = { profitable: true, estimatedGasUnits: 500000 },
    profile = {
      chainId: 1,
      maxRouteHops: 3,
      maxGasUnits: 1000000,
      maxQuoteAgeMs: 10000,
      maxPoolStateAgeMs: 10000,
    };
  assert.equal(
    executionGuard({ route, quote, economics, profile, head: 100 }),
    true
  );
  assert.throws(
    () => executionGuard({ route, quote, economics, profile, head: 101 }),
    /stale/
  );
  assert.throws(
    () =>
      executionGuard({
        route,
        quote,
        economics: { ...economics, profitable: false },
        profile,
        head: 100,
      }),
    /profit/
  );
});
test("commissioning cannot pass without matching fork proof and seven-day burn-in", () => {
  const profile = { fingerprint: "x" };
  assert.throws(
    () =>
      buildReport({
        profile,
        forkProof: {
          profileFingerprint: "x",
          passed: true,
          txHash: "0x1",
          blockNumber: 1,
        },
        paperBurnIn: {
          profileFingerprint: "x",
          passed: false,
          continuousMs: 10,
          simulated: 1,
        },
      }),
    /seven-day/
  );
  assert.throws(
    () =>
      buildReport({
        profile,
        forkProof: { profileFingerprint: "other" },
        paperBurnIn: { profileFingerprint: "x" },
      }),
    /another/
  );
});
test("PAPER coordinator path never reaches signer or private submission", async () => {
  const state = new TradingStateMachine();
  state.paper();
  const ledger = new TradeLedger({ file: null });
  let signed = 0;
  const c = Object.create(Coordinator.prototype);
  Object.assign(c, {
    state,
    ledger,
    busy: false,
    overrides: {},
    profile: {
      maxCandidates: 1,
      borrowSymbols: ["DAI"],
      tokens: { DAI: A },
      borrowLimits: {
        DAI: { minProfit: "1", minAmount: "1", maxAmount: "100" },
      },
    },
    tokens: { parse: (_t, v) => bn(v) },
    flashloan: {
      terms: async () => ({ availableLiquidity: bn(1000), premiumBps: 9 }),
    },
    provider: {
      getBlock: async () => ({
        number: 100,
        hash: "0xabc",
        baseFeePerGas: bn(1),
      }),
    },
    burnIn: { record: () => {} },
    emit: () => {},
    reject: async () => {},
    execution: {
      reconcile: async () => 0,
      execute: async () => {
        signed++;
        throw new Error("must not sign");
      },
    },
  });
  const route = { id: "route", borrowToken: A, legs: [] };
  c.discover = async () => ({ candidates: [route] });
  c.refresh = async () => route;
  c.evaluate = async (_r, x) => ({
    quote: { borrowAmount: x, stateBlock: 100, route },
    economics: { profitable: true, expectedNetProfit: bn(10) },
  });
  c.converter = () => ({ toNative: async () => bn(10) });
  c.prepare = async (best) => {
    const record = {
      id: "paper",
      mode: "PAPER",
      status: "DISCOVERED",
      borrowToken: A,
      economics: best.economics,
    };
    await ledger.write(record);
    return { record, economics: best.economics };
  };
  const result = await c.cycle();
  assert.equal(result.simulated, true);
  assert.equal(signed, 0);
  assert.equal(ledger.recent()[0].status, "SIMULATED");
});
test("LIVE never submits a bundle that fails simulation", async () => {
  const { registry } = fixture(),
    route = scanTwoLeg(registry.edges(), [A], 100)[0],
    state = new TradingStateMachine();
  state.paper();
  state.arm({ ready: true });
  state.live();
  const ledger = new TradeLedger({ file: null });
  let submissions = 0;
  const block = { number: 100, hash: "0xabc" },
    economics = {
      profitable: true,
      estimatedGasUnits: bn(400000),
      expectedNetProfit: bn(100),
    },
    quote = { route, stateBlock: 100, quotedAt: Date.now() };
  const engine = new ExecutionEngine({
    profile: {
      chainId: 1,
      maxRouteHops: 3,
      maxGasUnits: 1000000,
      maxQuoteAgeMs: 10000,
      maxPoolStateAgeMs: 10000,
      maxDailyLossNative: "0.1",
    },
    state,
    ledger,
    provider: {
      getBlock: async () => block,
      getTransactionCount: async () => 0,
    },
    contract: { paused: async () => false },
    wallet: { address: pool(99), signTransaction: async () => signedTx },
    relays: {
      simulate: async () => [{ url: "relay", simulation: { error: "revert" } }],
      submit: async () => {
        submissions++;
      },
    },
    emit: () => {},
    calculateEconomics: async () => economics,
  });
  await assert.rejects(
    engine.execute(
      {
        record: { id: "live", mode: "LIVE", status: "DISCOVERED" },
        block,
        economics,
        quote,
        transaction: { gasLimit: bn(500000) },
      },
      { revision: state.revision }
    ),
    /No successful/
  );
  assert.equal(submissions, 0);
});
test("receipt accounting separates actual priority fee without double charging and uses settlement events", async () => {
  const iface = new utils.Interface([
    "event ProfitWithdrawn(address indexed token,address indexed recipient,uint256 amount)",
  ]);
  const event = iface.encodeEventLog(iface.getEvent("ProfitWithdrawn"), [
    A,
    B,
    100,
  ]);
  const balanceIface = new utils.Interface([
    "function balanceOf(address) view returns(uint256)",
  ]);
  const provider = {
    _isProvider: true,
    getBlock: async () => ({ hash: "0xblock", baseFeePerGas: bn(2) }),
    resolveName: async (a) => a,
    call: async (_tx, block) =>
      balanceIface.encodeFunctionResult("balanceOf", [
        Number(block) === 9 ? 1000 : 1100,
      ]),
  };
  const receipt = {
    status: 1,
    blockNumber: 10,
    blockHash: "0xblock",
    transactionHash: "0xtx",
    gasUsed: bn(10),
    effectiveGasPrice: bn(3),
    logs: [{ address: C, ...event }],
  };
  const result = await accountReceipt({
    provider,
    contract: { address: C, interface: iface },
    receipt,
    record: {
      borrowToken: A,
      profitRecipient: B,
      weth: B,
      economics: { expectedNetProfit: bn(55) },
      borrowToNative: async (v) => v,
    },
    nativeToBorrow: async () => bn(40),
  });
  assert.equal(result.actualGasCostNative.toString(), "30");
  assert.equal(result.builderPaymentNative.toString(), "10");
  assert.equal(result.realizedGrossProfit.toString(), "100");
  assert.equal(result.realizedNetProfit.toString(), "60");
  assert.equal(result.predictionError.toString(), "5");
  assert.equal(result.profitRecipientBalanceChange.toString(), "100");
});
