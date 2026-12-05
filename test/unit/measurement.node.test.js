// Item 7: every change measured the same way, against windows committed
// before they were replayed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { utils } = require("ethers");
const m = require("../../server/backrun/validation/measurement");
const { main } = require("../../scripts/measure");
const { run: compareFiles } = require("../../scripts/measure-compare");

const ROOT = path.join(__dirname, "../..");
const PLAN = path.join(ROOT, "docs/validation/measurement-plan.json");
const BASELINE = path.join(
  ROOT,
  "docs/validation/baselines/2026-10-24-discovery.json"
);

// A batch report as scripts/backrun-executor-batch.js writes it.
function batchReport({
  start,
  end,
  capital = [],
  flash = [],
  errors = 0,
  complete = true,
}) {
  const mode = (nets) => ({
    triggersWithMeasuredExecution: nets.length,
    netPositiveTriggers: nets.filter((n) => Number(n) > 0).length,
    aboveConfiguredMinimumTriggers: nets.filter((n) => Number(n) > 0.00001)
      .length,
    bestMeasured: nets.length
      ? {
          netAfterGasNative: utils
            .parseEther(nets.reduce((a, b) => (Number(a) > Number(b) ? a : b)))
            .toString(),
        }
      : null,
  });
  return {
    kind: "LOCAL_EXECUTOR_HISTORICAL_BATCH",
    executorVersion: 5,
    executorArtifactHash: "0xabc",
    startBlock: start,
    endBlock: end,
    status: "finished",
    complete,
    discoveredTriggers: 10,
    attemptedTriggers: 10,
    evaluatedTriggers: 10 - errors,
    technicalErrors: errors,
    truncated: false,
    byMode: { CAPITAL: mode(capital), FLASH_LOAN: mode(flash) },
  };
}

test("the committed plan is valid and has not changed since it was registered", () => {
  const { plan, hash } = m.loadPlan(PLAN);
  // Windows must not move once a run exists: a new set of windows is a new
  // plan with a new id. Update this hash only together with the plan id.
  assert.equal(plan.id, "measure-2026-12");
  assert.equal(
    hash,
    "874aa5e9dd7aea316a8e8dbbf6acfac87eb4f52fa1e54a51594da4cfda0f04c8"
  );
  const benchmark = plan.windows.filter((w) => w.kind === "benchmark");
  assert.deepEqual(
    benchmark.map((w) => [w.start, w.end]),
    [0, 1, 2, 3, 4].map((k) => [26200000 + k * 50000, 26200019 + k * 50000])
  );
  const control = plan.windows.find((w) => w.kind === "discovery_control");
  assert.deepEqual([control.start, control.end], [26115902 - 9, 26115902 + 10]);
  // Reformatting the file keeps the hash; moving a window changes it.
  assert.equal(m.planHash(JSON.parse(JSON.stringify(plan))), hash);
  const moved = JSON.parse(JSON.stringify(plan));
  moved.windows[1].start += 1;
  assert.notEqual(m.planHash(moved), hash);
});

test("a plan is refused when a window is malformed, repeated or too long", () => {
  const { plan } = m.loadPlan(PLAN);
  const variant = (change) => {
    const p = JSON.parse(JSON.stringify(plan));
    change(p);
    return () => m.validatePlan(p);
  };
  assert.throws(
    variant((p) => p.windows.push({ ...p.windows[0] })),
    /duplicate/
  );
  assert.throws(
    variant((p) => (p.windows[0].end = p.windows[0].start + 100)),
    /exceeds 100 blocks/
  );
  assert.throws(
    variant((p) => (p.windows[0].kind = "favourite")),
    /kind/
  );
  assert.throws(
    variant((p) => (p.batch.BACKRUN_BATCH_TOPOLOGY_PATH = 1)),
    /batch setting/
  );
  assert.throws(
    variant((p) => (p.windows[0].end = p.windows[0].start - 1)),
    /block range/
  );
});

test("a window runs with the plan's profile, the operator's archive transport and nothing else of theirs", () => {
  const { plan } = m.loadPlan(PLAN);
  const window = plan.windows[2];
  const env = m.windowEnv({
    plan,
    window,
    envFile: "/tmp/profile.env",
    base: {
      PATH: "/bin",
      HTTPS_PROXY: "http://proxy",
      BACKRUN_MAX_AMOUNT_WETH: "99",
      BACKRUN_BATCH_TOPOLOGY_PATH: "/tmp/mine.json",
      MIN_PROFIT_TOKEN: "5",
      PRIVATE_KEY: "0x01",
      BACKRUN_ARCHIVE_MIN_INTERVAL_MS: "250",
    },
    operator: { MAINNET_RPC_URL: "https://archive.example/v2" },
  });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.HTTPS_PROXY, "http://proxy");
  assert.equal(env.BACKRUN_MAX_AMOUNT_WETH, "1");
  assert.equal(env.BACKRUN_BATCH_TOPOLOGY_PATH, undefined);
  assert.equal(env.MIN_PROFIT_TOKEN, m.profileEnv(plan).MIN_PROFIT_TOKEN);
  assert.equal(env.PRIVATE_KEY, undefined);
  assert.equal(env.BACKRUN_ARCHIVE_MIN_INTERVAL_MS, "250");
  assert.equal(env.MAINNET_RPC_URL, "https://archive.example/v2");
  assert.equal(env.BACKRUN_BATCH_MAX_TRIGGERS, "1000");
  assert.deepEqual(
    [env.BACKRUN_START_BLOCK, env.BACKRUN_END_BLOCK],
    [String(window.start), String(window.end)]
  );
  assert.equal(env.PAPER_ENV_FILE, "/tmp/profile.env");
  assert.throws(
    () => m.windowEnv({ plan, window, base: {}, envFile: "x" }),
    /MAINNET_RPC_URL/
  );
});

test("a run's summary adds up triggers, keeps only the best profit, and refuses mixed builds", () => {
  const plan = { id: "p", pools: "fixture", windows: [] };
  const w = (id, kind, start) => ({ id, kind, start, end: start + 19 });
  const a = m.summarizeWindow(
    batchReport({ start: 100, end: 119, capital: ["0.002"], flash: ["0.001"] }),
    w("a", "benchmark", 100)
  );
  const b = m.summarizeWindow(
    batchReport({
      start: 200,
      end: 219,
      capital: ["0.004", "-0.001"],
      errors: 1,
      complete: false,
    }),
    w("b", "benchmark", 200)
  );
  const c = m.summarizeWindow(
    batchReport({ start: 1, end: 20, flash: ["0.009"] }),
    w("c", "discovery_control", 1)
  );
  const summary = m.summarizeRun({ plan, hash: "h", windows: [c, a, b] });
  const t = summary.benchmarkTotals;
  assert.equal(t.windows, 2);
  assert.equal(t.complete, false);
  assert.equal(t.evaluatedTriggers, 19);
  assert.equal(t.technicalErrors, 1);
  assert.equal(t.capital.netPositive, 2);
  assert.equal(t.capital.bestNetEth, "0.004");
  // The control window's profit stays out of the benchmark totals.
  assert.equal(t.flash.bestNetEth, "0.001");
  assert.throws(
    () =>
      m.summarizeWindow(
        batchReport({ start: 100, end: 118 }),
        w("a", "benchmark", 100)
      ),
    /covers 100-118/
  );
  assert.throws(
    () =>
      m.summarizeRun({
        plan,
        hash: "h",
        windows: [a, { ...b, executorArtifactHash: "0xdef" }],
      }),
    /different executor builds/
  );
});

test("npm run measure runs every window with the plan's settings and compares with the baseline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "measure-"));
  try {
    const batchOutput = path.join(dir, "batch.json"),
      out = path.join(dir, "run"),
      calls = [];
    const spawn = (_node, args, { env }) => {
      calls.push({
        script: path.basename(args[0]),
        start: Number(env.BACKRUN_START_BLOCK),
        end: Number(env.BACKRUN_END_BLOCK),
        env,
      });
      const flash = env.BACKRUN_START_BLOCK === "26115893" ? ["0.0031"] : [];
      fs.writeFileSync(
        batchOutput,
        JSON.stringify(
          batchReport({
            start: Number(env.BACKRUN_START_BLOCK),
            end: Number(env.BACKRUN_END_BLOCK),
            capital: ["0.001"],
            flash,
          })
        )
      );
      return { status: 0 };
    };
    const base = {
      PATH: process.env.PATH,
      MAINNET_RPC_URL: "https://archive.example/v2",
    };
    const { summary, text } = await main(
      ["--out", out, "--skip-scan-benchmark"],
      { spawn, base, batchOutput }
    );
    const { plan } = m.loadPlan(PLAN);
    assert.deepEqual(
      calls.map((c) => [c.start, c.end]),
      plan.windows.map((w) => [w.start, w.end])
    );
    assert.ok(
      calls.every(
        (c) =>
          c.script === "backrun-executor-batch.js" &&
          fs.existsSync(c.env.PAPER_ENV_FILE)
      )
    );
    assert.equal(summary.windows.length, 6);
    assert.equal(summary.benchmarkTotals.capital.netPositive, 5);
    assert.ok(summary.profileFingerprint);
    for (const w of plan.windows)
      assert.ok(fs.existsSync(path.join(out, `${w.id}.json`)));
    const saved = path.join(out, "summary.json");
    assert.equal(
      JSON.parse(fs.readFileSync(saved, "utf8")).planHash,
      m.loadPlan(PLAN).hash
    );
    // Against the transcribed baseline: the control window only.
    assert.match(text, /control-26115902/);
    assert.match(text, /flash best net ETH\s+0\.003047391\s+->\s+0\.0031/);
    assert.match(text, /executor v4 -> v5/);
    assert.match(text, /does not record its profile/);
    assert.ok(fs.existsSync(path.join(out, "summary.txt")));
    // Resuming keeps complete windows instead of replaying them.
    calls.length = 0;
    await main(
      [
        "--out",
        out,
        "--skip-scan-benchmark",
        "--resume",
        "--window",
        "w26250000",
      ],
      { spawn, base, batchOutput }
    );
    assert.equal(calls.length, 0);
    await assert.rejects(
      main(["--window", "w1"], { spawn, base, batchOutput }),
      /Unknown window w1/
    );
    // Two runs of the same plan compare window by window and in total.
    const compared = compareFiles([saved, saved]);
    assert.match(compared, /benchmark total/);
    assert.doesNotMatch(compared, /note:/);
    assert.throws(() =>
      compareFiles([saved, BASELINE.replace(".json", "-missing.json")])
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
