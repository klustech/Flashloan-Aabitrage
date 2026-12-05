#!/usr/bin/env node
// Measure the current code against the pre-registered plan
// (docs/validation/measurement-plan.json): the historical executor batch over
// every window, then the scan latency benchmark, written to one summary and
// compared with a baseline. See docs/validation/MEASUREMENT.md.
//
//   npm run measure -- [--plan <file>] [--window <id>]... [--out <dir>]
//                      [--baseline <summary.json>] [--resume] [--skip-scan-benchmark]
//
// Needs an archive RPC in MAINNET_RPC_URL (environment or .env). Nothing else
// from the operator's configuration is used: the profile is the plan's.
const fs = require("fs");
const path = require("path");
const { spawnSync, execFileSync } = require("child_process");
const dotenv = require("dotenv");
const measurement = require("../server/backrun/validation/measurement");
const { productionProfile } = require("../server/config/productionProfile");
const { EXECUTOR_VERSION } = require("../server/config/executorVersion");

const ROOT = path.resolve(__dirname, "..");
const BATCH_OUTPUT = path.join(
  ROOT,
  "runtime/backrun/local-executor-batch.json"
);
const DEFAULT_PLAN = "docs/validation/measurement-plan.json";
const DEFAULT_BASELINE = "docs/validation/baselines/2026-10-24-discovery.json";

function options(argv) {
  const out = { windows: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i],
      value = () => {
        if (argv[i + 1] === undefined) throw new Error(`${arg} needs a value`);
        return argv[++i];
      };
    if (arg === "--plan") out.plan = value();
    else if (arg === "--window") out.windows.push(value());
    else if (arg === "--out") out.out = value();
    else if (arg === "--baseline") out.baseline = value();
    else if (arg === "--resume") out.resume = true;
    else if (arg === "--skip-scan-benchmark") out.skipScanBenchmark = true;
    else throw new Error(`Unknown option ${arg}`);
  }
  return out;
}

function git(args) {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
async function scanBenchmark() {
  const { run } = require("./scan-latency-benchmark");
  const report = await run({ latencyMs: 50, blocks: 6, dbMs: 2, env: {} });
  const warm = report.results.slice(1);
  return {
    settings: { latencyMs: 50, blocks: 6, dbMs: 2 },
    warmMedianMs: median(warm.map((r) => r.durationMs)),
    warmMedianScreened: median(warm.map((r) => r.screened)),
    warmMedianRpcCalls: median(warm.map((r) => r.rpcCalls)),
  };
}

async function main(
  argv = process.argv.slice(2),
  { spawn = spawnSync, base = process.env, batchOutput = BATCH_OUTPUT } = {}
) {
  const opts = options(argv);
  const { plan, hash } = measurement.loadPlan(
    path.resolve(ROOT, opts.plan || DEFAULT_PLAN)
  );
  const selected = opts.windows.length
    ? plan.windows.filter((w) => opts.windows.includes(w.id))
    : plan.windows;
  const unknown = opts.windows.filter(
    (id) => !plan.windows.some((w) => w.id === id)
  );
  if (unknown.length) throw new Error(`Unknown window ${unknown.join(", ")}`);
  const operatorFile = path.join(ROOT, ".env");
  const operator = fs.existsSync(operatorFile)
    ? dotenv.parse(fs.readFileSync(operatorFile, "utf8"))
    : {};
  const commit = git(["rev-parse", "HEAD"]),
    dirty = Boolean(git(["status", "--porcelain", "--untracked-files=no"]));
  const out = path.resolve(
    ROOT,
    opts.out ||
      path.join(
        "runtime/measurements",
        plan.id,
        `${(commit || "unknown").slice(0, 12)}${dirty ? "-dirty" : ""}`
      )
  );
  fs.mkdirSync(out, { recursive: true });
  // The batch reads this through PAPER_ENV_FILE; the window env already
  // carries every value, so the file is the record of the profile used.
  const profile = measurement.profileEnv(plan);
  const envFile = path.join(out, "profile.env");
  fs.writeFileSync(
    envFile,
    Object.entries(profile)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n"
  );
  const fingerprint = productionProfile({
    ...profile,
    MAINNET_RPC_URL: "http://127.0.0.1:1",
  }).fingerprint;

  const windows = [];
  for (const window of selected) {
    const file = path.join(out, `${window.id}.json`);
    if (opts.resume && fs.existsSync(file)) {
      const saved = measurement.summarizeWindow(
        JSON.parse(fs.readFileSync(file, "utf8")),
        window
      );
      if (saved.complete) {
        console.log(`[measure] ${window.id}: complete report kept`);
        windows.push(saved);
        continue;
      }
    }
    console.log(`[measure] ${window.id}: blocks ${window.start}-${window.end}`);
    const env = measurement.windowEnv({
      plan,
      window,
      base,
      operator,
      envFile,
    });
    if (fs.existsSync(batchOutput)) fs.unlinkSync(batchOutput);
    const result = spawn(
      process.execPath,
      [path.join(ROOT, "scripts/backrun-executor-batch.js"), "--anvil"],
      { cwd: ROOT, env, stdio: "inherit" }
    );
    if (!fs.existsSync(batchOutput))
      throw new Error(
        `Window ${window.id}: the batch wrote no report (exit ${result.status})`
      );
    fs.copyFileSync(batchOutput, file);
    windows.push(
      measurement.summarizeWindow(
        JSON.parse(fs.readFileSync(file, "utf8")),
        window
      )
    );
  }

  const summary = measurement.summarizeRun({
    plan,
    hash,
    windows,
    meta: {
      label: `${(commit || "unknown").slice(0, 12)}${dirty ? "-dirty" : ""}`,
      commit,
      dirty,
      expectedExecutorVersion: EXECUTOR_VERSION,
      profileFingerprint: fingerprint,
      recordedAt: new Date().toISOString(),
      ...(opts.skipScanBenchmark
        ? {}
        : { scanBenchmark: await scanBenchmark() }),
    },
  });
  fs.writeFileSync(
    path.join(out, "summary.json"),
    JSON.stringify(summary, null, 2) + "\n"
  );
  const lines = [measurement.formatSummary(summary)];
  const baselineFile = path.resolve(ROOT, opts.baseline || DEFAULT_BASELINE);
  if (fs.existsSync(baselineFile)) {
    const baseline = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
    lines.push(
      "",
      measurement.formatComparison(measurement.compare(baseline, summary))
    );
  }
  const text = lines.join("\n");
  fs.writeFileSync(path.join(out, "summary.txt"), text + "\n");
  return {
    summary,
    text: `${text}\n\nwritten to ${path.relative(ROOT, out) || "."}`,
  };
}

if (require.main === module)
  main()
    .then(({ summary, text }) => {
      console.log(text);
      if (!summary.windows.every((w) => w.complete)) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
module.exports = { main, options };
