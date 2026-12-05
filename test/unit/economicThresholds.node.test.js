// Evidence for the economic thresholds: rejection rows carry the amounts that
// decided them, the threshold report reads them back, and the bundle's base
// fee is the exact one of the block it targets.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { utils } = require("ethers");
const { bn, serialize } = require("../../server/bot/units");
const { Coordinator } = require("../../server/bot/coordinator");
const { TradingStateMachine } = require("../../server/bot/stateMachine");
const {
  builderTip,
  nextBaseFee,
} = require("../../server/execution/builderTip");
const {
  ThresholdReport,
  formatReport,
} = require("../../server/bot/thresholdReport");
const { run } = require("../../scripts/threshold-report");

const A = "0x0000000000000000000000000000000000000001";
const SIZE = bn(1e9),
  FEE = SIZE.mul(9).div(10000),
  FLOOR = bn(1e7);

test("the bundle pays the exact base fee of the block after the parent", () => {
  const gwei = (x) => utils.parseUnits(String(x), "gwei");
  const parent = (gasUsed) => ({
    baseFeePerGas: gwei(10),
    gasUsed,
    gasLimit: 30e6,
  });
  assert.equal(nextBaseFee(parent(15e6)).toString(), gwei(10).toString());
  assert.equal(nextBaseFee(parent(30e6)).toString(), gwei(11.25).toString());
  assert.equal(nextBaseFee(parent(0)).toString(), gwei(8.75).toString());
  // A base fee too small to move by 1/8 still rises by one wei over target.
  assert.equal(
    nextBaseFee({
      baseFeePerGas: 8,
      gasUsed: 15e6 + 1,
      gasLimit: 30e6,
    }).toString(),
    "9"
  );
  // Without the parent's gas figures, the most the next base fee can be.
  assert.equal(
    nextBaseFee({ baseFeePerGas: gwei(10) }).toString(),
    gwei(11.25).toString()
  );
  const tip = builderTip({
    profitNativeWei: utils.parseEther("0.01"),
    baseFeePerGas: gwei(10),
    parentGasUsed: 12e6,
    parentGasLimit: 30e6,
    gasLimit: 500000,
    maxBuilderShareBps: 1500,
    maxPriorityFeePerGas: gwei(5),
  });
  assert.equal(tip.baseFeePerGas.toString(), gwei(9.75).toString());
  assert.equal(
    tip.maxFeePerGas.toString(),
    tip.baseFeePerGas.add(tip.maxPriorityFeePerGas).toString()
  );
});

// A coordinator with real screening, evaluation, economics and rejection, over
// routes whose exact output is a function of the input.
function screening() {
  const rows = [],
    state = new TradingStateMachine();
  state.paper();
  const c = Object.create(Coordinator.prototype);
  Object.assign(c, {
    state,
    overrides: {},
    profile: {
      borrowSymbols: ["DAI"],
      tokens: { DAI: A },
      borrowLimits: {
        DAI: {
          minProfit: FLOOR.toString(),
          minAmount: SIZE.toString(),
          maxAmount: SIZE.toString(),
        },
      },
      maxGasUnits: 2000000,
      maxBuilderShareBps: 1500,
      maxCandidates: 10,
      maxScreenedCandidates: 48,
      maxSizedCandidates: 1,
      screeningConcurrency: 1,
      scanBudgetMs: 5000,
    },
    scanStats: {},
    candidateIndex: { markScreened: () => {} },
    ledger: { queueDropped: (row) => (rows.push(serialize(row)), row) },
    emit: () => {},
    tokens: {
      parse: (_t, v) => bn(v),
      get: () => ({ symbol: "DAI", decimals: 0 }),
    },
    refresh: async (route) => route,
    terms: async () => ({
      source: "aave",
      premiumBps: 9,
      availableLiquidity: SIZE.mul(10),
    }),
    flashloan: { fee: (amount) => bn(amount).mul(9).div(10000) },
    quoter: {
      quoteRoute: async (route, amount) => ({
        route,
        borrowAmount: bn(amount),
        expectedFinalAmount: route.out(bn(amount)),
      }),
    },
    converter: () => ({ toNative: async (x) => x, toBorrow: async (x) => x }),
  });
  const route = (id, out, spreadPpm = bn(5000)) => ({
    id,
    borrowToken: A,
    legs: [],
    spreadPpm,
    out,
  });
  const routes = [
    route("loss", (x) => x.sub(1)),
    route("fee", (x) => x.add(FEE.div(2))),
    route("floor", (x) => x.add(FEE).add(FLOOR.div(2))),
    // About 15% of the gross goes to the builder: net misses the floor that
    // the gross clears.
    route("builder", (x) => x.add(FEE).add(FLOOR.mul(11).div(10))),
    route("marginal", (x) => x, bn(100)),
    route("profitable", (x) => x.add(FEE).add(FLOOR.mul(10))),
  ];
  const block = {
    number: 7,
    hash: "0x07",
    baseFeePerGas: bn(0),
    gasUsed: bn(0),
    gasLimit: bn(30e6),
  };
  return {
    rows,
    run: () =>
      c.screenCandidates(
        routes,
        block,
        state.revision,
        new AbortController().signal,
        Date.now() + 5000
      ),
  };
}

test("each rejection records its reason, its scan block and the amounts that decided it", async () => {
  const s = screening();
  const passed = await s.run();
  assert.deepEqual(
    passed.map((p) => p.route.id),
    ["profitable"]
  );
  const row = Object.fromEntries(s.rows.map((r) => [r.candidateId, r]));
  assert.equal(row.loss.reason, "loss_before_flash_fee");
  assert.equal(row.fee.reason, "below_flash_fee");
  assert.equal(row.floor.reason, "below_min_profit");
  assert.equal(row.floor.economics.grossProfit, FLOOR.div(2).toString());
  assert.equal(row.floor.economics.minimumRequiredProfit, FLOOR.toString());
  assert.equal(row.floor.economics.flashloanSource, "aave");
  assert.equal(row.builder.reason, "exact_screen_not_profitable");
  const e = row.builder.economics;
  assert.ok(bn(e.estimatedBuilderPaymentBorrowToken).gt(0));
  assert.ok(bn(e.expectedNetProfit).lt(FLOOR));
  assert.equal(row.marginal.reason, "marginal_spread_below_premium");
  assert.deepEqual(row.marginal.marginal, {
    spreadPpm: "100",
    premiumBps: 9,
    flashloanSource: "aave",
  });
  for (const r of s.rows) assert.equal(r.stateBlock, 7);
});

test("the threshold report says what each threshold rejected", async () => {
  const s = screening();
  await s.run();
  const report = new ThresholdReport();
  for (const r of s.rows) report.add({ ...r, mode: "PAPER" });
  // A trade written at each status change, and one that never landed.
  const trade = {
    id: "t1",
    mode: "LIVE",
    token: { symbol: "DAI", decimals: 0 },
    txHash: "0x1",
    economics: {
      grossProfit: "1000",
      estimatedBuilderPaymentBorrowToken: "120",
    },
  };
  report.add({ ...trade, status: "SUBMITTED" });
  report.add({ ...trade, status: "INCLUDED", predictionError: "-30" });
  report.add({ ...trade, id: "t2", status: "SUBMITTED" });
  report.add({
    ...trade,
    id: "t2",
    status: "DROPPED",
    reason: "target_block_passed",
  });
  const result = report.result();
  const dai = result.tokens.find((t) => t.symbol === "DAI");
  assert.equal(dai.rejected, 5);
  assert.deepEqual(dai.flashFee.lossBeforeFee, { rows: 1, routes: 1 });
  assert.deepEqual(dai.flashFee.belowFee, { aave: { rows: 1, routes: 1 } });
  assert.deepEqual(dai.flashFee.marginalBelowFee, {
    aave: { rows: 1, routes: 1 },
  });
  // Rejected on a gross of half the floor: reaches the gas check only below it.
  const gross = dai.floor.grossUpperBound.reachGasCheckAtFactorBps;
  assert.equal(gross[2500].rows, 1);
  assert.equal(gross[5000].rows, 0);
  // Priced net of gas and builder: just under the floor.
  const net = dai.floor.net;
  assert.equal(net.priced.rows, 1);
  assert.equal(net.belowFloor.rows, 1);
  assert.equal(net.passAtFactorBps[5000].rows, 1);
  assert.equal(net.passAtFactorBps[10000].rows, 0);
  assert.equal(dai.builder.rejectedByBuilderPaymentAlone.rows, 1);
  const live = result.trades.find((t) => t.symbol === "DAI");
  assert.equal(live.submitted, 2);
  assert.equal(live.landed, 1);
  assert.deepEqual(live.predictionError, {
    trades: 1,
    mean: "-30",
    worst: "-30",
  });
  assert.deepEqual(live.landedByBuilderShareBps, {
    1000: { submitted: 2, landed: 1 },
  });
  const text = formatReport(result);
  assert.match(text, /rejected by the builder payment alone: 1 \/ 1/);
  assert.match(text, /1\/2 landed/);
});

test("the report command streams a ledger file, filters by mode and skips malformed lines", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "thresholds-"));
  try {
    const s = screening();
    await s.run();
    const file = path.join(dir, "executions.jsonl");
    fs.writeFileSync(
      file,
      [
        ...s.rows.map((r) => JSON.stringify({ ...r, mode: "PAPER" })),
        "{not json",
        "",
      ].join("\n")
    );
    const all = JSON.parse(await run(["--ledger", file, "--json"], {}));
    assert.equal(all.rows, 5);
    assert.equal(all.malformed, 1);
    const live = JSON.parse(
      await run(["--ledger", file, "--mode", "LIVE", "--json"], {})
    );
    assert.equal(live.rows, 0);
    assert.equal(live.ignored, 5);
    assert.match(await run(["--ledger", file], {}), /LIVE submissions/);
    await assert.rejects(
      run(["--ledger", path.join(dir, "missing.jsonl")], {}),
      /No ledger/
    );
    await assert.rejects(
      run(["--mode", "SHADOW"], { EXECUTION_LEDGER_PATH: file }),
      /PAPER or LIVE/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
