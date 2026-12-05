# Production core implementation and commissioning

The application now uses an Ethereum-only deterministic execution path. This document describes implemented behavior and the operational checks still required on a configured deployment. Passing local tests does not establish profitable mainnet execution.

## Implementation map

| Blueprint phases | Implementation                                                                           | Behavior                                                                                                                                                                                                                                                                              |
| ---------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0, 11, 12        | `server/config/productionProfile.js`                                                     | Ethereum, Aave V2, Uniswap V2/V3, Sushi V2, Pancake V3; two/three-leg cycles. Backrunning is opt-in (`BACKRUN_ENABLED`); public fallback, cross-chain forwarding and RL execution are disabled.                                                                                       |
| 1, 2             | `server/market/`, `server/scripts/crossDexScanner.js`, `server/bot/opportunityEngine.js` | Chain-verified token decimals; canonical pool edges; parallel pools and triangles retain pool identity and direction.                                                                                                                                                                 |
| 3, 4             | `server/bot/quoteEngine.js`, `profitabilityEngine.js`, `tradeSizer.js`                   | Executable quotes include DEX fees once; bounded sizing uses provisional gas costs, then the selected route must pass full transaction gas estimation, simulation and measured net economics.                                                                                         |
| 5                | `server/dex/`                                                                            | Factory discovery, exact-pool verification, state reads, quotes and swap-step builders. Pancake V3 has its own factory, Quoter V2, fee tiers and DEX enum. Legacy Balancer/Curve helpers remain outside the production profile; missing IDs/indices fail validation.                  |
| 6                | `server/flashloan/aaveV2.js`, `server/backrun/fundingEngine.js`                          | Live Aave V2 premium/liquidity plus adaptive per-opportunity selection between owned executor capital and flash liquidity. Thin opportunities are rejected when funding cost removes net profit.                                                                                      |
| 7, 10            | `server/bot/executionEngine.js`, `server/execution/`, `server/risk/`                     | Pinned quotes, call simulation, gas estimates, native builder budgets, mandatory successful bundle simulation, private-only next-block submission and rechecks at signing/submission.                                                                                                 |
| 8                | `server/bot/stateMachine.js`, `/api/trading/*`                                           | STOPPED → PAPER → LIVE_ARMED → LIVE_RUNNING; pause disarms. Start/reset/restart never restores LIVE. Arming expires after 60 seconds.                                                                                                                                                 |
| 9                | `tradeLedger.js`, `receiptAccounting.js`, execution migration                            | Durable lifecycle, exact tx hashes, confirmed receipts, gas/priority costs, executor profit events, recipient block balance changes and prediction error.                                                                                                                             |
| 13, 14           | Coordinator behind `botLogic.js`; `TradingControl.jsx`                                   | Existing entry points and tabs remain. New controls and panel show pool identities, token units, status, estimates and realized values. Decorative ML auto-execute is removed.                                                                                                        |
| 15               | `frontend/server.js`, production Compose, readiness checks                               | Same-origin server proxy holds API_KEY; no browser signing key or API_KEY. Loopback ports by default; API/WebSocket authentication and origin checks. LIVE checks executor role, governance admin, recipient, approved routers, code hash, version, chain, Aave and router factories. |
| 16               | `contracts/ArbitrageFlashloan.sol`, production invariant tests                           | Active callback commitment, principal/premium/profit validation, continuity, nonzero output limits, actual output balance deltas, allowance cleanup, pause and no subsidy from prefunded tokens.                                                                                      |
| 17–19            | Fork proof test, paper heartbeat, commissioning report                                   | Reproducible real fork proof and seven-day continuous PAPER evidence are required before LIVE can be armed. These are deployment commissioning gates.                                                                                                                                 |

## Private operation

Create `.env` from the production environment example and supply your real RPC, PostgreSQL, API authentication and executor configuration. Keep credentials out of git. `PRIVATE_KEY` is optional for PAPER, required only for LIVE/deployment. PAPER requires `OPERATOR_ADDRESS` (the executor role holder) and uses that address as `eth_call` sender without signing.

For a new contract deployment, `npm run deploy:production` deploys the hardened executor and timelock on Ethereum. This command spends real deployment gas; it is **not** executed by the application or this implementation. Copy the non-secret addresses and expected runtime hash from `runtime/deployment.json` into `.env`. Existing contracts are not automatically upgraded. The current executor exposes `executorVersion=5`: the executor-only pre-funded capital path and hardened Aave V2 and Balancer Vault flash-loan paths, with admin/executor role separation and an on-chain router allowlist (see [EXECUTOR_GOVERNANCE.md](security/EXECUTOR_GOVERNANCE.md) and [EXECUTOR_V5.md](architecture/EXECUTOR_V5.md)). Readiness accepts only version 5, so older deployments must be explicitly redeployed with a new expected bytecode hash. Redeploying changes the profile fingerprint, so PAPER continuity and commissioning evidence start again.

Run the database migration before updating an existing deployment:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run db:migrate:executions
docker compose -f docker-compose.production.yml up -d --build
```

For an existing Docker database, run the migration in the API service after PostgreSQL starts:

```sh
docker compose -f docker-compose.production.yml exec api node scripts/migrate-executions.js
```

Fresh production databases apply the schema and execution migration during initialization. API and dashboard bind published ports to `127.0.0.1`. Connect remotely with an SSH tunnel or a private network:

```sh
ssh -L 3002:127.0.0.1:3002 user@your-server
```

Open `http://localhost:3002`. The production dashboard build uses the private operator view; Auth0 remains available for other builds. Network restriction and the server-side API proxy are the security boundary. Do not expose the dashboard publicly. Start scanner → PAPER. The dashboard's **Arm live trading** checks readiness; **GO LIVE** is a separate action. Emergency pause changes backend state immediately. Already submitted transactions may still be included; their hashes remain tracked.

## Block-driven scanning and latency

The API and both standalone entry points now subscribe to new blocks rather than scanning once per minute or every ten seconds. `MAINNET_WEBSOCKET` supplies earlier wakeups when configured; an independent HTTP block subscription polls every second and continues if WebSocket disconnects. WebSocket heights are checked against the authoritative HTTP provider before scheduling. Duplicate notifications coalesce, only the latest queued head runs, and scans never overlap. New heads cancel obsolete sizing. Normal cancellation/expiration does not disarm LIVE; other execution failures retain the pause behavior.

`PoolStateCache` persists canonical topology only, keyed by the production profile. Restart verifies token metadata, factory/pool identity and fresh on-chain state before use. Subsequent blocks query complete ranges of state-changing pool/factory event topics and filter returned addresses against the registry. This avoids address arrays, which ethers v5 rejects. Coverage includes V2 Sync, V3 Initialize/Mint/Burn, both Uniswap and Pancake V3 Swap signatures, and PairCreated/PoolCreated. Unrelated pools are ignored. RPC log limits/errors still trigger the full-refresh fallback; the latest error is exposed as `cache.lastLogError`. Only affected pools read new reserves or V3 slot/liquidity state; unchanged states advance only after successful log coverage. Reorgs, gaps over 64 blocks and log-query failure cause a full state refresh. Factory events discover newly created pools immediately; periodic discovery every 300 blocks covers other topology changes. Empty pools remain tracked so later liquidity additions are detected. Cache updates commit atomically after a canonical block-hash check, and late results from cancelled RPC requests cannot overwrite a newer snapshot.

`CandidateIndex` caches two/three-leg route topology and reprices only routes touching changed pools. Fee-aware marginal spread removes impossible candidates before executable quoting. Exact screening now advances in batches rather than taking a fixed marginal prefix. Changed two-leg routes and triangles get the first slots, with slots for unchanged routes too. Each lane favors untried routes over previously screened routes, so failed prefixes rotate on successive blocks. `EXACT_QUOTE_CANDIDATES=4` controls batch size, and `SCREENING_CONCURRENCY` (default 2, at most one batch) how many candidates in a batch are evaluated at once. Failed batches continue up to `MAX_SCREENED_CANDIDATES=48` attempted routes (hard configurable ceiling 128), enough exact-profitable finalists, or the screening deadline. Screening uses at most half the warm scan budget and reserves the other half for sizing/preparation; completed exact quotes survive a screening deadline, while outer cancellation, a changed block or mode invalidates the scan. The default is one fully sized route, four sizing samples and one refinement; `SIZED_CANDIDATES` may be raised to at most three. Executable quote promises and Aave terms are reused within the pinned block and cleared when its hash changes. Gas during screening is a heuristic, which can miss opportunities; it cannot authorize execution. Every selected route still needs two full executor calls, a measured gas estimate with margin, measured net profitability and a fresh head check. LIVE additionally retains readiness checks, signer/contract/risk guards and mandatory matching profitable relay simulation. There is no stale-head or public-mempool fallback.

Warm scans have a default five-second budget; initial metadata/discovery has a sixty-second allowance. The budget stops application work, but RPC transports can finish requests already sent. A private submission returns its tracked hash immediately; later block callbacks reconcile receipts, including while trading is paused, instead of holding the scanner for a 45-second receipt wait.

`/api/trading` and the existing control panel expose scan duration, stage timings, quote requests/cache hits, discovery/state/log counts, indexed/repriced candidates, cached block and scheduler source/cancellation counts. Profile changes invalidate commissioning evidence and reset paper continuity. `screeningBatches`, `screeningAttempted`, `screeningPassed` and `screeningStopReason` distinguish exhaustion, sufficient finalists, the candidate cap and the screening deadline. Existing `.env` files should use batch size 4 and `MAX_SCREENED_CANDIDATES=48`; increasing the batch size to 12 is no longer necessary to advance past failed routes. Screening remains bounded and may miss opportunities; it does not exhaustively optimize every route in one block.

Deterministic regression coverage processes 200 steady blocks with one initial discovery, zero repeated metadata reads and exactly 100 dynamic pool reads when one of two pools changes on alternate blocks. Other tests cover restart verification, factory discovery, reorg/log-failure/gap recovery, quote invalidation, overlapping notifications, budget cancellation and cancellation before signing. A five-token regression builds thousands of routes with a misleading high-marginal V3 triangle prefix, uses exact V2 reserve math and controlled failing V3 quotes, and verifies the PAPER coordinator progresses to the profitable V2 route, two executor calls and one gas estimate. These executor RPCs are stubbed in the deterministic regression; this is not a new live fork execution proof. Real ethers v5 and FallbackProvider tests cover topic-filtered incremental updates and persisted topology restart. Other tests cover candidate caps, lane rotation, concurrency, screening deadlines, late results and mode cancellation. This demonstrates reduced work; actual RPC/relay latency, competitive inclusion and profitability still require measurements on the configured deployment. PAPER remains unsigned and does not commission relay compatibility.

## Repeat the known-opportunity local check

For an already-running local fork with a deployed executor and manufactured discrepancy, keep the fork and miner running. Restore `SCAN_TOKENS=DAI,WETH,USDC,USDT,WBTC`, `BORROW_TOKENS=DAI`, `EXACT_QUOTE_CANDIDATES=4`, `MAX_SCREENED_CANDIDATES=48`, and `SIZED_CANDIDATES=1` in your local `.env`. Restart the API only, then select PAPER again. Rebuild/restart the dashboard if you want the new screening telemetry. Do not restart the fork, which would erase its local pool changes.

Inspect `GET /api/trading` for advancing blocks/scans, nonzero `screeningBatches`, and eventual `SIMULATED` with two transaction calls and one gas estimate. The chosen route may use a different counter-venue than the manual quote. On stable empty blocks, `cache.reusedPools` should equal the tracked pool count and `logFallbacks` should stop increasing. If log fallback resumes, inspect `cache.lastLogError`; provider limits still require a full refresh rather than trusting incomplete logs. Screens need not exceed four when a profitable route is already in the first diversified batch.

Repeated SIMULATED records are expected in PAPER because no transaction consumes the local discrepancy. Expected profit is not realized profit. Manufactured prices and local zero-base-fee economics demonstrate software integration only; they cannot supply the genuine fork proof, normal-market burn-in or relay commissioning evidence required for LIVE.

## Economics and accounting

All token amounts are integer base units with token-specific decimals. Gas is native ETH. Builder payment uses a bounded share of executable profit converted into ETH. The transaction pays builders through priority fees; direct coinbase transfers are unsupported and rejected by simulation validation.

Gas and builder costs are allocated from one exact-output borrow-token → WETH quote for the aggregate native cost, so conversion price impact is not understated by converting each cost independently. Predicted gas is priced at the signed gas limit (the executor's estimate plus 20%) and the exact base fee of the target block. A bundle targets only the block after the one it was priced at, so that base fee follows from the parent block by EIP-1559; only when the parent's gas figures are missing does the worst case, 12.5% above the parent's, apply. Receipt gas uses `gasUsed × effectiveGasPrice`; priority fees are displayed separately but included only once in net P&L.

Realized gross token profit comes from the executor's profit-transfer event. Recipient before/after block balance changes are recorded separately because other transactions in the same block can affect that balance. Receipt costs are valued at the receipt block using an exact-output quote. This is an executable valuation of gas, not a claim that the token-to-ETH conversion itself occurred.

Ledger states: DISCOVERED, SIMULATED, SUBMITTED, INCLUDED, REVERTED, DROPPED. Relay acceptance is never counted as inclusion. An uncertain submission stays pending and blocks another trade until receipts or target expiry resolve it. Confirmation checks and receipt block hashes protect accounting. The local journal is fsynced and PostgreSQL stores the full payload without floating-point conversion. The new panel groups P&L and prediction errors by token. Legacy DAI charts consume only settled DAI executions; historical predicted-profit rows are not treated as new realized P&L.

### RPC work per scan

Each round trip to the node costs the scan budget, so the scan avoids the ones that add nothing:

- **Uniswap V2 and SushiSwap quotes are computed locally.** The router's `getAmountsOut`/`getAmountsIn` are the library formula over the pair's reserves at the queried block. A leg carrying reserves read at that same block (`stateBlock`) gets the same answer without a request; the router's reverts are reproduced. Any other leg still asks the router. Uniswap V3 and Pancake V3 quotes still use their quoters.
- **Pool identity is checked once per pool, and router/quoter factories once per venue,** instead of once per pool every block. These lookups cannot change once a pool exists. Concurrent first checks share one request, and a failed check is retried next time.
- **A route is rejected on its profit in the borrow token before that profit is converted to ETH.**
- **Rejected candidates are written after the scan.** Each one is a `DROPPED` ledger row, and a scan rejects dozens. They are queued and written as one batch (one journal fsync) when the cycle ends, instead of a database write and an fsync each inside screening. Rows that can lead to signing are still written durably before the scan continues. A database failure still journals the batch locally and is counted in `rejectionFlushErrors` on `/api/trading`. Queued rows are lost if the process dies before the flush.

`SCREENING_CONCURRENCY` multiplies the request rate, because each evaluation makes sequential V3 quoter calls. Raise it, together with `EXACT_QUOTE_CANDIDATES`, only with an RPC plan or node that allows the extra calls per second.

`npm run scan:benchmark` times screening and sizing through the real coordinator, adapters, quote engine and sizer against a simulated node with a fixed delay per call, and counts the calls (see [LATENCY_TESTING.md](validation/LATENCY_TESTING.md#post-block-scan)).

## Tuning the thresholds

Three settings decide whether a priced candidate becomes a trade:

- `BORROW_MIN_PROFIT_<SYMBOL>` (arbitrage) and `BACKRUN_MIN_PROFIT_<SYMBOL>`
  (backruns): the expected profit left after the flash-loan fee, gas and the
  builder payment. It is a margin against misprediction, since the executor
  enforces it on chain together with the costs.
- `MAX_BUILDER_SHARE_BPS` (default 1500): the share of the gross paid to the
  block builder as priority fee, capped at 5 gwei per gas. Builders order by
  payment, so a lower share keeps more of each trade and wins fewer blocks.
- `FLASHLOAN_SOURCES`: which lenders' fees a trade must beat.

Change them from evidence, not by feel. Every rejected arbitrage candidate is
a `DROPPED` ledger row with its reason, its scan block (`stateBlock`) and,
where it was priced, the amounts that decided it (`economics`):

| Reason                          | Meaning                                                                   | What could rescue it                  |
| ------------------------------- | ------------------------------------------------------------------------- | ------------------------------------- |
| `marginal_spread_below_premium` | Marginal spread at or below the lender's fee (`marginal`)                 | A cheaper lender                      |
| `loss_before_flash_fee`         | The route returns less than it borrows                                    | Nothing                               |
| `below_flash_fee`               | Gains less than the flash-loan fee                                        | A cheaper lender                      |
| `below_min_profit`              | Gains more than the fee but no more than the floor, before gas            | At most a lower floor (gas still due) |
| `exact_screen_not_profitable`   | Net of estimated gas and builder payment, below the floor or not positive | A lower floor or builder share        |
| `no_profitable_exact_size`      | No size in the search cleared the floor (economics of the best size)      | A lower floor or builder share        |
| `Net profit below minimum`      | Below the floor at the measured gas estimate                              | A lower floor or builder share        |

These replace the single `Not profitable after premium` reason of earlier
ledgers, which recorded no amounts. Screening prices gas with a heuristic
(`gasEstimation: screening_heuristic`); only `Net profit below minimum` uses
the executor's own estimate.

`npm run thresholds:report` reads the ledger (`EXECUTION_LEDGER_PATH`, or
`--ledger <path>`) as a stream and reports, per borrow token:

- rejections by reason, as rows and as distinct routes (a gap that lasts
  several blocks is one route but several rows);
- how many candidates priced net of costs would pass at 0%, 10%, 25%, 50% and
  100% of their floor, with their expected net, and an upper bound for those
  rejected on gross before gas;
- how many the builder payment alone rejected, and how many only a cheaper
  lender could rescue;
- for submitted trades (LIVE only): the share that landed, by effective
  builder share, and realized minus expected net profit over included trades.

Options: `--since <date>` and `--mode PAPER|LIVE` restrict the rows; `--json`
prints the full result.

How to read it:

- **Floor.** Lower a floor only toward what the evidence covers: the realized
  shortfall of included trades (the worst `realized minus expected` figure) is
  the misprediction the floor must absorb. PAPER shows how many candidates a
  lower floor would admit, never how accurate their prediction is.
- **Builder share.** PAPER can show what the share costs in candidates, not
  what it buys in inclusion. Change it only with LIVE inclusion rates by share,
  or with the backrun builder-competition gate
  (`npm run backrun:validate:economics`), which reports for each measured
  backrun the largest share that still leaves the minimum.
- **Lender.** Many `below_flash_fee` or `marginal_spread_below_premium` rows
  under `aave` mean the Balancer Vault lacked the token or the size.

The thresholds are part of the profile fingerprint, so changing any of them
restarts PAPER continuity and commissioning evidence. Compare reports over the
same kind of period before and after, starting a new ledger file
(`EXECUTION_LEDGER_PATH`) or using `--since`.

## Borrow tokens

`BORROW_TOKENS` lists the tokens arbitrage routes start and end in. The templates scan `DAI,WETH,USDC`; the code default is still `DAI` alone. Every borrow token has its own token-denominated limits: `BORROW_MIN_PROFIT_<SYMBOL>` (the profit floor, also sent to the executor as its on-chain minimum together with the gas and builder budget), and `BORROW_MIN_AMOUNT_<SYMBOL>` and `BORROW_MAX_AMOUNT_<SYMBOL>` (the sizing range, further capped by the chosen lender's liquidity). With a single borrow token the older global `MIN_PROFIT_TOKEN`, `MIN_BORROW_AMOUNT` and `MAX_BORROW_AMOUNT` still apply when the per-token values are absent, so existing single-token profiles resolve unchanged. With several borrow tokens all three per-token values are required for each one, and startup refuses a profile that lacks any of them. One number cannot mean the same thing in DAI and WETH, so the dashboard's borrow-amount settings apply only with a single borrow token; with several, the API refuses to change them.

Gas and builder costs are converted into the borrow token through its Uniswap V2 pool against WETH, so a borrow token needs such a pool. The limits are part of the profile fingerprint: changing them restarts PAPER continuity and invalidates earlier commissioning evidence.

## Flash-loan sources

`FLASHLOAN_SOURCES` lists where the scanner may borrow, in order of preference
at equal cost. The default, `balancer,aave`, borrows from the Balancer V2 Vault
(`BALANCER_VAULT`, default `0xBA12222222228d8Ba445958a75a0704d566BF2C8`) or from
Aave V2. For each borrow token at each block the scanner reads both lenders'
terms at that block: the Vault's fee from its protocol fees collector and its
balance of the token, and Aave's premium and reserve liquidity. It then sizes
the trade with one of them: the lender that can lend the whole borrow cap,
then the cheaper one at that amount. A cheaper lender that holds less than the
cap loses to one that holds all of it; a lender whose read fails drops out for
that block. The ledger records the choice as `flashloanSource`.

`initiateBalancerFlashLoan` refuses routes through Balancer pools, because the
Vault's reentrancy lock covers both. The scanner trades no Balancer pools.

Set `FLASHLOAN_SOURCES=aave` to borrow from Aave only. The deployed executor
must match the profile: `deploy:production` passes the Vault only when
`balancer` is listed, and readiness fails when `balancer` is listed but the
executor's `balancerVault()` differs. Backrun FLASH_LOAN funding still borrows
from Aave only.

## Curve 3pool

With `SCAN_CURVE_3POOL=true` (the default) the scanner prices the Curve
DAI/USDC/USDT 3pool (`CURVE_3POOL`, default
`0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7`) beside the V2 and V3 venues.

- **One view per pair.** The registry holds pairs, so the pool appears once for
  each pair of its coins that the profile scans (DAI/USDC, DAI/USDT and
  USDC/USDT with the templates' tokens). Each view keeps the coin indices of its
  two tokens. A route never uses the pool twice.
- **Exact quotes.** A Curve leg is quoted with the pool's own `get_dy` at the
  scan block, which includes the fee and the current amplification. The
  executor calls `exchange` with the same coin indices; the pool is its own
  router.
- **Scoring and sizing.** A state read takes the view's two coin balances and a
  `get_dy` probe each way, a millionth of the input coin's balance: four calls
  per view whenever the pool changes. Candidate scoring uses the probe rate.
  The sizing seed treats a Curve leg as a constant-product pool at those
  balances and the probe rate. That understates a StableSwap pool's depth near
  its peg, so the seed errs small; the exact search that follows corrects it.
- **Change detection.** `TokenExchange`, the liquidity events and the fee and
  amplification events mark the pool changed. While the amplification ramps,
  prices move every block without an event, so a quiet pool keeps its last
  probe until it next emits an event or periodic discovery reads it again. A
  lagging probe can mis-rank a candidate. It cannot mis-price a trade, because
  quotes are exact at the scan block.
- **Deployment and readiness.** `deploy:production` approves every profile
  router, so the pool is approved with the others. Readiness checks that the
  pool has code and that its `coins(i)` are the profile's. An executor without
  the pool approved fails the router check until the timelock approves it with
  `setRouter`. Set `SCAN_CURVE_3POOL=false` to scan without the pool.
- **Backruns.** See [BACKRUN_ENGINE.md](BACKRUN_ENGINE.md): MEV-Share hints that
  touch the pool are rejected; signed triggers are replayed on the fork.

The setting and the pool address are part of the profile fingerprint.

## Commissioning gates still require a configured environment

1. Set a real archive-capable `MAINNET_RPC_URL` and fixed `FORK_BLOCK_NUMBER` where a genuine profitable supported route exists. Run `npm run test:fork:proof`. This test discovers real pools, uses real Aave V2 fork state, executes the current contract and proves the recipient's token balance increases. It never mocks DEX state or creates an artificial discrepancy. Failure to find a real profitable route is a failed proof. Its report is `runtime/fork-proof.json`.
2. Run the actual deployment continuously in PAPER for at least seven days. `runtime/paper-burn-in.json` records heartbeats, simulation count and rejection reasons. Gaps over three minutes or a changed profile reset the continuity window. At least one complete profitable transaction simulation is required. PAPER never signs trade transactions, so Flashbots bundle simulation is explicitly reported as not run in PAPER.
3. Run `npm run commission:report` in that deployment, with matching fork and PAPER reports. It refuses incomplete or mismatched evidence and writes `runtime/commissioning.json`.
4. Verify the executor role, governance admin, recipient, approved routers, code hash, router factories, Aave provider and signer gas balance. Open the dashboard, start PAPER, arm, then choose GO LIVE for controlled commissioning. Set small hard `BORROW_MAX_AMOUNT_<SYMBOL>` limits (or `MAX_BORROW_AMOUNT` with a single borrow token) and a daily loss ceiling before generating evidence.

No live trade, mainnet deployment, seven-day burn-in or profitable fork proof is claimed by local tests. A newly deployed executor and external RPC/relay access remain necessary before LIVE commissioning.

## Validation commands

```sh
npm run test:core
npm test
cd frontend
npm ci --ignore-scripts --legacy-peer-deps
CI=true npm test -- --watchAll=false --runInBand
CI=false npm run build
```

The `Production core` workflow also validates the PostgreSQL execution migration and persistence precision on a real PostgreSQL service. Fork tests stay explicit and require archive RPC configuration; they are not substituted with mocks.

Protocol references used for the adapters and simulation contract:

- https://developer.pancakeswap.finance/contracts/v3/addresses
- https://docs.flashbots.net/flashbots-auction/advanced/rpc-endpoint
- https://developers.uniswap.org/docs/protocols/v3/deployments/v3-ethereum-deployments

Pool event coverage reference: https://github.com/pancakeswap/pancake-v3-contracts/blob/main/projects/v3-core/contracts/interfaces/pool/IPancakeV3PoolEvents.sol
