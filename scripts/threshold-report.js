#!/usr/bin/env node
// Threshold evidence from the execution ledger: what the minimum-profit
// floor, the builder share and the flash-loan fee each rejected, and how
// submitted trades fared. Reads the ledger as a stream, so a multi-gigabyte
// PAPER ledger is fine. See docs/PRODUCTION_COMPLETION.md#tuning-the-thresholds.
//
//   npm run thresholds:report -- [--ledger <path>] [--since <date>] [--mode PAPER|LIVE] [--json]
require("dotenv").config();
const fs = require("fs");
const readline = require("readline");
const {
  ThresholdReport,
  formatReport,
} = require("../server/bot/thresholdReport");

function options(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (["--ledger", "--since", "--mode"].includes(arg)) {
      if (argv[i + 1] === undefined) throw new Error(`${arg} needs a value`);
      out[arg.slice(2)] = argv[++i];
    } else throw new Error(`Unknown option ${arg}`);
  }
  return out;
}

async function run(argv = process.argv.slice(2), env = process.env) {
  const opts = options(argv);
  const file =
    opts.ledger || env.EXECUTION_LEDGER_PATH || "runtime/executions.jsonl";
  if (!fs.existsSync(file)) throw new Error(`No ledger at ${file}`);
  const since = opts.since ? Date.parse(opts.since) : 0;
  if (opts.since && !Number.isFinite(since))
    throw new Error("--since must be a date");
  if (opts.mode && !["PAPER", "LIVE"].includes(opts.mode))
    throw new Error("--mode must be PAPER or LIVE");
  const report = new ThresholdReport({ since, mode: opts.mode || null });
  let malformed = 0;
  const lines = readline.createInterface({
    input: fs.createReadStream(file, "utf8"),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    report.add(row);
  }
  const result = { ledger: file, malformed, ...report.result() };
  return opts.json
    ? JSON.stringify(result, null, 2)
    : `${formatReport(result)}${
        malformed ? `\n${malformed} malformed lines skipped` : ""
      }`;
}

if (require.main === module)
  run()
    .then((out) => console.log(out))
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
module.exports = { run, options };
