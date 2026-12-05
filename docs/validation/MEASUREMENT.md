# Measuring a change

Every change meant to find more or better trades is measured the same way, so
that two results differ because the code differs and for no other reason:

- the same **block windows**, chosen before any of them was replayed;
- the same **profile**: the committed PAPER templates, never an operator's
  private settings;
- the same **summary format**, which records what else could make two runs
  differ (plan, executor build, profile fingerprint, technical errors).

`npm run measure` does all three for the historical executor batch and the scan
latency benchmark. The seven-day PAPER run and `npm run thresholds:report`
(see [PRODUCTION_COMPLETION.md](../PRODUCTION_COMPLETION.md#tuning-the-thresholds))
measure what history replay cannot.

## The plan

[`measurement-plan.json`](measurement-plan.json), plan `measure-2026-12`:

| Window             | Blocks              | Kind                                       |
| ------------------ | ------------------- | ------------------------------------------ |
| `control-26115902` | 26115893 - 26115912 | Discovery control: the October runs' range |
| `w26200000`        | 26200000 - 26200019 | Benchmark                                  |
| `w26250000`        | 26250000 - 26250019 | Benchmark                                  |
| `w26300000`        | 26300000 - 26300019 | Benchmark                                  |
| `w26350000`        | 26350000 - 26350019 | Benchmark                                  |
| `w26400000`        | 26400000 - 26400019 | Benchmark                                  |

The benchmark windows follow a rule fixed before any of them was replayed:
20 blocks every 50,000 blocks from 26,200,000 (mid October to mid November
2026). The control window is the range of the October discovery runs, so a
result compares with that baseline; it was chosen because it held a known
profitable trade, so it is never evidence of how often trades exist.

The plan also fixes:

- **Profile:** `server/config/mainnet-paper.env.example` then
  `server/config/backrun-paper.env.example`. Only the archive transport comes
  from the operator: `MAINNET_RPC_URL`, `BACKRUN_ARCHIVE_MIN_INTERVAL_MS`,
  `BACKRUN_ARCHIVE_MAX_ATTEMPTS` and `BACKRUN_REPLAY_MINING_TIMEOUT_MS`. Every
  other setting of the operator's environment or `.env` is dropped, and
  `PRIVATE_KEY` is never passed.
- **Pools:** the batch's fixture pools (the Uniswap V3 and PancakeSwap V3
  WETH/USDT 0.01% pools). This is the October universe; it was picked around
  the known example, so the benchmark windows are unbiased in time but not in
  pools.
- **Batch settings:** up to 1,000 triggers per window (no truncation), 32
  routes, 10 sizing samples, 5 refinements, 3 finalists.

A plan never changes once a run exists. `test/unit/measurement.node.test.js`
pins its hash, so moving a window fails CI. A different set of windows (more
pools, longer windows) is a new plan with a new id, and its runs compare only
with each other.

## Running it

It needs an archive RPC: the windows are historical. Anvil forks each block
from it and replays the block's own transactions before the executor, so a
window reads a great deal of state. Expect hours for the whole plan, and a
paid or archive-enabled plan at the provider.

```bash
export MAINNET_RPC_URL=<archive RPC URL>
```

```bash
npm run backrun:install-anvil
```

```bash
npm run measure
```

Options:

- `--window <id>` (repeatable): only those windows.
- `--resume`: keep windows whose saved report is already complete.
- `--out <dir>`: where to write (default
  `runtime/measurements/<plan>/<commit>[-dirty]`).
- `--baseline <summary.json>`: what to compare with (default: the transcribed
  24 October baseline).
- `--skip-scan-benchmark`.

The output directory holds each window's full batch report (`<window>.json`),
the profile used (`profile.env`), `summary.json` and `summary.txt`. The command
exits non-zero when a window is incomplete: a discovered trigger was not
evaluated, or a technical error occurred.

In GitHub: **Actions → Measurement → Run workflow**, with the
`MAINNET_ARCHIVE_RPC_URL` secret in the `validation` environment. The result is
in the step summary and the `measurement-<commit>` artifact.

## Comparing

```bash
npm run measure:compare -- <before>/summary.json <after>/summary.json
```

It compares windows with the same id and blocks, and the benchmark totals when
both runs used the same plan. It notes a different plan, pool universe,
profile fingerprint or executor version. Trigger counts add up across windows;
profits are alternatives on the same pools and are never summed, only the best
is shown.

[`baselines/2026-10-24-discovery.json`](baselines/2026-10-24-discovery.json) is
the 24 October discovery run, transcribed from
[OPEN_SOURCE_VALIDATION.md](../OPEN_SOURCE_VALIDATION.md) (executor v4): 42
triggers, 40 evaluated, 2 technical errors, 3 net-positive with capital, 2
with a flash loan, best flash-loan result about +0.00305 ETH. Its range is
assumed to be the fixture range; the run's own report was not kept.

## What it does and does not measure

- **Measured:** the backrun engine and executor on real historical blocks, with
  canonical receipts verified: trigger discovery, route sizing, capital and
  Aave flash-loan funding, gas at the block's own fees. The scan benchmark adds
  the arbitrage scanner's speed against a simulated node.
- **Not measured here:** the arbitrage scanner's opportunities (Balancer loans,
  the Curve 3pool, more borrow tokens): those come from PAPER and the threshold
  report. Nor builder inclusion, order-flow availability or realized profit.
- **Sample size:** 100 benchmark blocks on two pools. Counts this small detect
  regressions and large changes; they do not estimate a daily rate.
