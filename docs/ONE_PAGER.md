# Flashloan Arbitrage Bot — One-Pager

## 1. Problem Statement

Decentralised exchanges often exhibit fleeting price discrepancies across liquidity pools. Manual arbitrage is slow and capital-inefficient, missing most flash-loan opportunities.

## 2. Solution

An automated flash-loan executor that:

- Instantly borrows ERC-20 tokens from the Balancer V2 Vault or Aave V2, whichever lends the trade size for less
- Performs multi-hop swaps; the executor supports Uniswap V2/V3, SushiSwap, PancakeSwap V3, Balancer and Curve routers, each approved by governance. The scanner prices Uniswap V2/V3, SushiSwap, PancakeSwap V3 and the Curve DAI/USDC/USDT 3pool
- Is profit-or-revert on-chain: a trade reverts unless it nets at least the borrowed amount + flash-loan fee (Aave premium or Balancer Vault fee) + minimum profit (any loss reverts the whole transaction)
- Submits via Flashbots / private relays by default to avoid front-running

## 3. Key Metrics

- **Latency:** measured per stage (T0–T9) by the latency gate; see [LATENCY_TESTING.md](validation/LATENCY_TESTING.md). No fixed figure is claimed.
- **Profit Threshold:** configurable minimum per borrow token (`BORROW_MIN_PROFIT_<SYMBOL>` for arbitrage over DAI, WETH and USDC; `BACKRUN_MIN_PROFIT_<SYMBOL>` per settlement token for backruns), enforced on-chain as profit-or-revert
- **Downside:** a losing trade reverts, so the route itself cannot lose principal. Remaining risks: hot-key compromise, approvals to approved routers, gas spent on reverted or included-but-unprofitable submissions, and capital held for capital-funded trades. LIVE trading stops at a daily realized-loss limit (`MAX_DAILY_LOSS_ETH`) and pauses after a run of losing settlements (`MAX_CONSECUTIVE_LOSSES`).
- **Tests:** node:test core suite (`npm run test:core`), Hardhat contract and API tests (`npm test`), Foundry property tests of the executor (`forge test`), and mainnet-fork proofs when an RPC is configured
- **On-chain Live Demo:** not yet deployed

## 4. Market Opportunity

- **Market size:** large DEX liquidity on Ethereum, but the arbitrage and backrun opportunity is contested by well-capitalised searchers. No market-size figure here is sourced or claimed.
- **Revenue Potential:** Highly variable and competitive; actual returns depend on market conditions, MEV competition and gas costs. No revenue figure is guaranteed. (Any dollar-per-day target should be treated as an illustrative goal, not a projection.)

## 5. Competitive Differentiators

- **Exact simulation before signing:** routes are re-quoted at the head block and bundles simulated before any signature
- **Private submission:** Flashbots / approved private relays, one transaction in flight
- **Sizing:** reserve-math seed refined by exact quotes, within a profile cap
- **Commissioning gates:** LIVE needs a passing fork proof and a seven-day PAPER burn-in for the same profile fingerprint
- **End-to-End Monitoring:** Prometheus + Grafana dashboards and alerts

## 6. Roadmap

| Phase          | Deliverables                                                  | Status      |
| -------------- | ------------------------------------------------------------- | ----------- |
| **Alpha**      | Mainnet-fork executor, PAPER pipeline, dashboard, test suites | Complete    |
| **Commission** | Fork proof, full backrun validation, seven-day PAPER burn-in  | In progress |
| **Production** | Mainnet deployment with minimal limits, formal security audit | Not started |
| **Scale-Up**   | Multi-chain support                                           | Not planned |

## 7. Code & Contacts

- **Code:** https://github.com/klustech/Flashloan-Aabitrage
- **Security reports:** see [SECURITY.md](../SECURITY.md) (private vulnerability reporting)
