// Measure every change the same way: a plan of block windows committed before
// any of them is replayed, run with the profile the committed templates
// define, summarized in one format and compared run against run.
//
// A run's summary records what could make two runs differ besides the code:
// the plan (by hash), the executor build, the profile fingerprint, and each
// window's coverage and technical errors.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const dotenv = require("dotenv");
const { utils, BigNumber } = require("ethers");

const ROOT = path.resolve(__dirname, "../../..");
const KINDS = new Set(["discovery_control", "benchmark"]);
const MAX_WINDOW_BLOCKS = 100; // the historical batch's own bound
// Archive transport settings may differ per operator: they change how fast
// a run reads, never what it measures.
const TRANSPORT = [
  "MAINNET_RPC_URL",
  "BACKRUN_ARCHIVE_MIN_INTERVAL_MS",
  "BACKRUN_ARCHIVE_MAX_ATTEMPTS",
  "BACKRUN_REPLAY_MINING_TIMEOUT_MS",
];
const CONFIG_PREFIXES = [
  "BACKRUN_",
  "BORROW_",
  "PAPER_",
  "SCAN_",
  "FLASHLOAN_",
];

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
// Formatting a plan file does not change its hash; changing a window does.
const planHash = (plan) =>
  crypto.createHash("sha256").update(stable(plan)).digest("hex");

function validatePlan(plan) {
  if (!plan || typeof plan !== "object")
    throw new Error("Measurement plan must be an object");
  if (typeof plan.id !== "string" || !/^[\w.-]+$/.test(plan.id))
    throw new Error("Measurement plan id required");
  if (!Array.isArray(plan.profile) || !plan.profile.length)
    throw new Error("Measurement plan profile templates required");
  if (plan.pools !== "fixture" && typeof plan.pools !== "string")
    throw new Error(
      'Measurement plan pools must be "fixture" or a topology file'
    );
  for (const [key, value] of Object.entries(plan.batch || {}))
    if (
      !key.startsWith("BACKRUN_BATCH_") ||
      key === "BACKRUN_BATCH_TOPOLOGY_PATH" ||
      !Number.isSafeInteger(value)
    )
      throw new Error(`Invalid measurement batch setting ${key}`);
  if (!Array.isArray(plan.windows) || !plan.windows.length)
    throw new Error("Measurement plan windows required");
  const ids = new Set();
  for (const w of plan.windows) {
    if (typeof w.id !== "string" || !/^[\w.-]+$/.test(w.id) || ids.has(w.id))
      throw new Error(`Invalid or duplicate window id ${w.id}`);
    ids.add(w.id);
    if (!KINDS.has(w.kind)) throw new Error(`Invalid window kind for ${w.id}`);
    if (
      !Number.isSafeInteger(w.start) ||
      !Number.isSafeInteger(w.end) ||
      w.start < 1 ||
      w.end < w.start
    )
      throw new Error(`Invalid block range for ${w.id}`);
    if (w.end - w.start + 1 > MAX_WINDOW_BLOCKS)
      throw new Error(`Window ${w.id} exceeds ${MAX_WINDOW_BLOCKS} blocks`);
  }
  return plan;
}

function loadPlan(file) {
  const plan = validatePlan(JSON.parse(fs.readFileSync(file, "utf8")));
  return { plan, hash: planHash(plan) };
}

// The profile the plan names: its env templates, merged in order.
function profileEnv(plan, root = ROOT) {
  return Object.assign(
    {},
    ...plan.profile.map((file) =>
      dotenv.parse(fs.readFileSync(path.join(root, file), "utf8"))
    )
  );
}

// Every variable an env template defines is a profile setting.
function configKeys(root = ROOT) {
  const files = [
    path.join(root, ".env.example"),
    ...fs
      .readdirSync(path.join(root, "server/config"))
      .filter((f) => f.endsWith(".env.example"))
      .map((f) => path.join(root, "server/config", f)),
  ].filter((f) => fs.existsSync(f));
  return new Set(
    files.flatMap((f) => Object.keys(dotenv.parse(fs.readFileSync(f, "utf8"))))
  );
}

// The environment one window's batch runs with: the operator's system and
// archive transport variables, the plan's profile, and nothing else of
// theirs. `envFile` is what the batch's own dotenv load reads.
function windowEnv({
  plan,
  window,
  base = process.env,
  operator = {},
  envFile,
  root = ROOT,
}) {
  const keys = configKeys(root),
    env = {};
  for (const [key, value] of Object.entries(base))
    if (!keys.has(key) && !CONFIG_PREFIXES.some((p) => key.startsWith(p)))
      env[key] = value;
  Object.assign(env, profileEnv(plan, root));
  for (const [key, value] of Object.entries(plan.batch || {}))
    env[key] = String(value);
  if (plan.pools !== "fixture")
    env.BACKRUN_BATCH_TOPOLOGY_PATH = path.resolve(root, plan.pools);
  for (const key of TRANSPORT) {
    const value = base[key] || operator[key];
    if (value !== undefined && value !== "") env[key] = value;
    else delete env[key];
  }
  if (!env.MAINNET_RPC_URL)
    throw new Error("MAINNET_RPC_URL archive endpoint required");
  env.BACKRUN_START_BLOCK = String(window.start);
  env.BACKRUN_END_BLOCK = String(window.end);
  env.PAPER_ENV_FILE = envFile;
  delete env.PRIVATE_KEY;
  return env;
}

const eth = (value) =>
  value === undefined || value === null
    ? null
    : utils.formatEther(BigNumber.from(value));
function modeSummary(mode = {}) {
  return {
    measured: mode.triggersWithMeasuredExecution ?? 0,
    netPositive: mode.netPositiveTriggers ?? 0,
    aboveMinimum: mode.aboveConfiguredMinimumTriggers ?? 0,
    bestNetEth: eth(mode.bestMeasured?.netAfterGasNative),
  };
}

function summarizeWindow(report, window) {
  if (report?.kind !== "LOCAL_EXECUTOR_HISTORICAL_BATCH")
    throw new Error(`Window ${window.id}: not a batch report`);
  if (report.startBlock !== window.start || report.endBlock !== window.end)
    throw new Error(
      `Window ${window.id}: report covers ${report.startBlock}-${report.endBlock}`
    );
  return {
    id: window.id,
    kind: window.kind,
    start: window.start,
    end: window.end,
    status: report.status,
    complete: Boolean(report.complete),
    discoveredTriggers: report.discoveredTriggers ?? null,
    attemptedTriggers: report.attemptedTriggers ?? 0,
    evaluatedTriggers: report.evaluatedTriggers ?? 0,
    technicalErrors: report.technicalErrors ?? 0,
    truncated: Boolean(report.truncated),
    executorVersion: report.executorVersion,
    executorArtifactHash: report.executorArtifactHash,
    capital: modeSummary(report.byMode?.CAPITAL),
    flash: modeSummary(report.byMode?.FLASH_LOAN),
  };
}

const larger = (a, b) =>
  a === null
    ? b
    : b === null
    ? a
    : utils.parseEther(a).gte(utils.parseEther(b))
    ? a
    : b;
// Trigger counts add up; profits are mutually exclusive alternatives and are
// never summed, only the best is kept.
function totals(windows) {
  const out = {
    windows: windows.length,
    complete: windows.every((w) => w.complete),
  };
  for (const key of [
    "discoveredTriggers",
    "attemptedTriggers",
    "evaluatedTriggers",
    "technicalErrors",
  ])
    out[key] = windows.reduce((sum, w) => sum + (w[key] || 0), 0);
  for (const mode of ["capital", "flash"])
    out[mode] = {
      measured: windows.reduce((s, w) => s + w[mode].measured, 0),
      netPositive: windows.reduce((s, w) => s + w[mode].netPositive, 0),
      aboveMinimum: windows.reduce((s, w) => s + w[mode].aboveMinimum, 0),
      bestNetEth: windows.reduce(
        (best, w) => larger(best, w[mode].bestNetEth),
        null
      ),
    };
  return out;
}

function summarizeRun({ plan, hash, windows, meta = {} }) {
  const builds = new Set(
    windows.map((w) => `${w.executorVersion}:${w.executorArtifactHash}`)
  );
  if (builds.size > 1)
    throw new Error("Windows were measured with different executor builds");
  return {
    kind: "MEASUREMENT",
    planId: plan.id,
    planHash: hash,
    pools: plan.pools,
    ...meta,
    executorVersion: windows[0]?.executorVersion ?? null,
    executorArtifactHash: windows[0]?.executorArtifactHash ?? null,
    windows,
    benchmarkTotals: totals(windows.filter((w) => w.kind === "benchmark")),
  };
}

const METRICS = [
  ["discovered", (w) => w.discoveredTriggers],
  ["evaluated", (w) => w.evaluatedTriggers],
  ["technical errors", (w) => w.technicalErrors],
  ["capital net-positive", (w) => w.capital?.netPositive],
  ["flash net-positive", (w) => w.flash?.netPositive],
  ["capital best net ETH", (w) => w.capital?.bestNetEth],
  ["flash best net ETH", (w) => w.flash?.bestNetEth],
];

function compare(before, after) {
  const notes = [];
  if (before.planHash && after.planHash && before.planHash !== after.planHash)
    notes.push(
      "different plans: only windows with the same id and range are compared"
    );
  if (before.pools !== after.pools)
    notes.push("different pool universes: counts are not comparable");
  if (!before.profileFingerprint || !after.profileFingerprint)
    notes.push("one run does not record its profile: settings may differ");
  else if (before.profileFingerprint !== after.profileFingerprint)
    notes.push(
      "different profile fingerprints: thresholds or settings changed between runs"
    );
  if (before.executorVersion !== after.executorVersion)
    notes.push(
      `executor v${before.executorVersion} -> v${after.executorVersion}`
    );
  const rows = [];
  const byId = new Map((before.windows || []).map((w) => [w.id, w]));
  for (const w of after.windows || []) {
    const b = byId.get(w.id);
    if (!b) continue;
    if (b.start !== w.start || b.end !== w.end) {
      notes.push(
        `window ${w.id} covers different blocks in the two runs: skipped`
      );
      continue;
    }
    for (const [metric, get] of METRICS)
      rows.push({
        window: w.id,
        metric,
        before: get(b) ?? null,
        after: get(w) ?? null,
      });
  }
  if (
    before.benchmarkTotals?.windows &&
    after.benchmarkTotals?.windows &&
    !notes.some((n) => n.startsWith("different plans"))
  )
    for (const [metric, get] of METRICS)
      rows.push({
        window: "benchmark total",
        metric,
        before: get(before.benchmarkTotals) ?? null,
        after: get(after.benchmarkTotals) ?? null,
      });
  return {
    before: before.label || before.commit || before.planId,
    after: after.label || after.commit || after.planId,
    notes,
    rows,
  };
}

function formatComparison(result) {
  const lines = [`before: ${result.before}`, `after:  ${result.after}`];
  for (const note of result.notes) lines.push(`note: ${note}`);
  if (!result.rows.length) lines.push("no comparable windows");
  let current;
  for (const r of result.rows) {
    if (r.window !== current) {
      current = r.window;
      lines.push("", r.window);
    }
    lines.push(
      `  ${r.metric.padEnd(22)} ${String(r.before ?? "-").padStart(
        14
      )}  ->  ${String(r.after ?? "-")}`
    );
  }
  return lines.join("\n");
}

function formatSummary(summary) {
  const lines = [
    `plan ${summary.planId} (${summary.planHash?.slice(0, 12)}), commit ${
      summary.commit?.slice(0, 12) || "-"
    }${summary.dirty ? " with uncommitted changes" : ""}, executor v${
      summary.executorVersion
    }`,
    "window               blocks              disc  eval  err  cap+  flash+  best capital ETH   best flash ETH",
  ];
  const row = (id, w, blocks) =>
    [
      id.padEnd(20),
      blocks.padEnd(18),
      String(w.discoveredTriggers ?? "-").padStart(5),
      String(w.evaluatedTriggers).padStart(5),
      String(w.technicalErrors).padStart(4),
      String(w.capital.netPositive).padStart(5),
      String(w.flash.netPositive).padStart(7),
      String(w.capital.bestNetEth ?? "-").padStart(18),
      String(w.flash.bestNetEth ?? "-").padStart(16),
    ].join(" ");
  for (const w of summary.windows)
    lines.push(row(w.id + (w.complete ? "" : "*"), w, `${w.start}-${w.end}`));
  if (summary.benchmarkTotals?.windows)
    lines.push(
      row(
        "benchmark total",
        summary.benchmarkTotals,
        `${summary.benchmarkTotals.windows} windows`
      )
    );
  if (summary.windows.some((w) => !w.complete))
    lines.push(
      "* incomplete: not every discovered trigger was evaluated without a technical error"
    );
  if (summary.scanBenchmark)
    lines.push(
      `scan benchmark: warm median ${summary.scanBenchmark.warmMedianMs} ms, ${summary.scanBenchmark.warmMedianRpcCalls} RPC calls`
    );
  return lines.join("\n");
}

module.exports = {
  validatePlan,
  loadPlan,
  planHash,
  profileEnv,
  configKeys,
  windowEnv,
  summarizeWindow,
  summarizeRun,
  totals,
  compare,
  formatComparison,
  formatSummary,
  TRANSPORT,
};
