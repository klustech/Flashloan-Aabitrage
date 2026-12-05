#!/usr/bin/env node
"use strict";
// Times the post-block arbitrage scan (screening and sizing) against a
// simulated RPC with a fixed per-call delay, and counts the RPC calls it
// makes. It runs the real Coordinator cycle, DEX adapters, quote engine and
// trade sizer; only the node, Aave terms and the executor are stand-ins. The
// cycle stops before executor simulation, which costs the same fixed calls
// whatever the scan does.
//
//   node scripts/scan-latency-benchmark.js [--latency-ms 50] [--blocks 6]
//     [--db-ms 2] [--concurrency 2] [--json]
//
// --concurrency sets SCREENING_CONCURRENCY for the run.
//
// The pool universe is synthetic (scripts/lib/simulatedDexChain.js). Use the
// numbers to compare scan versions, not as a forecast of mainnet latency.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { utils } = require("ethers");
const { SimulatedDexChain } = require("./lib/simulatedDexChain");
const { Coordinator } = require("../server/bot/coordinator");
const { CandidateIndex } = require("../server/bot/opportunityEngine");
const { TradingStateMachine } = require("../server/bot/stateMachine");
const { TradeLedger } = require("../server/bot/tradeLedger");
const { address } = require("../server/bot/units");

function option(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
}

async function run({ latencyMs = 50, blocks = 6, dbMs = 2, env = {} } = {}) {
  const chain = new SimulatedDexChain({ latencyMs, env });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scan-benchmark-"));
  const state = new TradingStateMachine();
  state.paper();
  // The production ledger: an fsynced local journal plus a database write.
  const ledger = new TradeLedger({
    file: path.join(dir, "executions.jsonl"),
    persist: () => new Promise((resolve) => setTimeout(resolve, dbMs)),
  });
  const c = new Coordinator({
    provider: chain.provider,
    profile: chain.profile,
    state,
    ledger,
  });
  Object.assign(c, {
    tokens: chain.tokens,
    candidateIndex: new CandidateIndex(),
    burnIn: { record: () => {} },
    emit: () => {},
    initialize: async () => {},
    execution: { reconcile: async () => 0 },
    flashloan: {
      terms: async () => ({
        source: "aave",
        premiumBps: 9,
        availableLiquidity: utils.parseUnits("1000000000", 18),
      }),
      fee: (amount, terms) => amount.mul(terms.premiumBps).add(5000).div(10000),
    },
    // Executor simulation is a fixed cost outside what this measures.
    prepare: async () => {
      throw new Error("benchmark stops before executor simulation");
    },
  });
  const borrowTokens = chain.profile.borrowSymbols.map((s) =>
    address(chain.profile.tokens[s])
  );
  const results = [];
  try {
    for (let i = 0; i < blocks; i++) {
      const { block, registry, changed } = chain.advance(20_000_000 + i);
      c.poolRegistry = registry;
      c.marketCache = { head: block, status: () => ({ block: block.number }) };
      c.discover = async () => ({
        block,
        candidates: c.candidateIndex.screeningCandidates(
          registry,
          borrowTokens,
          block.number,
          changed
        ),
      });
      chain.resetCounts();
      const started = Date.now();
      const outcome = await c.cycle();
      const s = c.latency;
      results.push({
        block: block.number,
        durationMs: Date.now() - started,
        screeningMs: s.stageTimes.screeningMs,
        sizingMs: s.stageTimes.sizingMs,
        candidates: s.candidates?.indexed,
        screened: s.screeningAttempted,
        passed: s.screeningPassed,
        stopReason: s.screeningStopReason,
        rpcCalls: chain.calls.total,
        peakConcurrency: chain.peakConcurrency,
        calls: { ...chain.calls },
        outcome: outcome.reason,
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return {
    latencyMs,
    dbMs,
    screeningConcurrency: chain.profile.screeningConcurrency,
    pools: chain.pools.length,
    results,
  };
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

if (require.main === module) {
  const latencyMs = option("latency-ms", 50),
    blocks = option("blocks", 6),
    dbMs = option("db-ms", 2),
    concurrency = option("concurrency", undefined);
  const env =
    concurrency === undefined
      ? {}
      : { SCREENING_CONCURRENCY: String(concurrency) };
  run({ latencyMs, blocks, dbMs, env })
    .then((report) => {
      if (process.argv.includes("--json")) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(
        `${report.pools} pools, ${latencyMs} ms per RPC call, ${dbMs} ms per database write, ` +
          `screening concurrency ${report.screeningConcurrency}`
      );
      console.log(
        "block      total  screen  sizing  screened  passed  rpc  stop reason"
      );
      for (const r of report.results)
        console.log(
          [
            String(r.block).padEnd(9),
            String(r.durationMs).padStart(6),
            String(r.screeningMs).padStart(7),
            String(r.sizingMs ?? "-").padStart(7),
            String(r.screened).padStart(9),
            String(r.passed).padStart(7),
            String(r.rpcCalls).padStart(4),
            ` ${r.stopReason}`,
          ].join(" ")
        );
      const warm = report.results.slice(1);
      console.log(
        `warm median: ${median(warm.map((r) => r.durationMs))} ms total, ` +
          `${median(warm.map((r) => r.screened))} candidates screened, ` +
          `${median(warm.map((r) => r.rpcCalls))} RPC calls`
      );
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { run };
