# Executor v5

`contracts/ArbitrageFlashloan.sol`, `executorVersion = 5`. The single source
of the expected version in code is `server/config/executorVersion.js`.
Readiness, fork proofs, sweep/batch reports, the evidence manifest, the
commissioning report, `/status` and the dashboard all use it. Evidence from
another version never satisfies v5 commissioning.

- **Constructor:** `(provider, profitRecipient, admin, executor, address[] routers, balancerVault)`.
  `balancerVault` is immutable; the zero address disables Balancer flash loans.
- **Funding paths:**
  - `initiateFlashLoan` (Aave V2 flash loan, repaid in `executeOperation`);
  - `initiateBalancerFlashLoan` (Balancer V2 Vault flash loan, repaid in
    `receiveFlashLoan`);
  - `executeCapitalArbitrage` (pre-funded capital).
  - All three are profit-or-revert against the caller's minimum profit and
    route only through approved routers.
- **Roles:** see [EXECUTOR_GOVERNANCE.md](../security/EXECUTOR_GOVERNANCE.md).
  The admin can never be an executor.

## What v5 changes

- **Balancer Vault flash loans.** The Vault charges the flash-loan fee that
  Balancer governance sets on its protocol fees collector, which has been zero
  for most of its history, instead of Aave V2's 9 bps.
  - Anyone can ask the Vault to lend to any contract. `receiveFlashLoan`
    therefore accepts only the Vault as caller, and only for the executor's
    own open loan. The loan is committed by hash in `initiateBalancerFlashLoan`,
    exactly as the Aave callback is.
  - The executor pays principal plus fee back to the Vault before the callback
    returns, and the Vault checks its balance afterwards.
  - The Vault holds one reentrancy lock for flash loans and swaps. A route
    financed by a Vault loan therefore cannot swap through Balancer pools, and
    `initiateBalancerFlashLoan` refuses such a route up front.
- **Curve pools whose `exchange` returns nothing.** The DAI/USDC/USDT 3pool
  (Vyper 0.2.4) returns no value from `exchange`. v4 declared a return value,
  so every 3pool swap reverted while it decoded the missing data. v5 calls
  `exchange` or `exchange_underlying` without decoding a result, through
  OpenZeppelin `Address.functionCall`, which requires code at the pool and
  bubbles its revert. As for every venue, the output is the balance change
  that `_executeSwap` measures.

## Tests

- **Adversarial suite** (`test/security/executorAdversarial.test.js`, malicious
  router in `contracts/mocks/MaliciousRouter.sol`) covers:
  - unapproved routers;
  - re-entry into the capital and flash paths, even with the executor role granted;
  - nested flash loans;
  - rescue, admin and callback calls from a router;
  - under-delivery and over-pull;
  - stale-quote profit floor;
  - wrong initiator, and a callback after completion;
  - admin attempting to trade.
- **v5 suite** (`test/security/executorV5.test.js`, `MockBalancerVault` and the
  Curve mocks in `contracts/mocks/`) covers:
  - Vault repayment with the fee rounded up, and profit paid out net of it;
  - a fee that eats the profit;
  - an executor deployed without a Vault;
  - a Vault loan the executor did not open, and a direct callback;
  - callback data that differs from the committed route;
  - Balancer swaps inside a Balancer loan;
  - nested loans and fake callbacks from a router mid-swap;
  - Aave and Balancer loans in sequence;
  - Curve pools with and without a return value, the pool's own revert, a
    worse rate than quoted, an unapproved pool and an address without code.
- **Property tests** (`test/foundry/ArbitrageFlashloan.t.sol`) fuzz the rate,
  size, minimum profit and Vault fee for the Balancer path, any caller against
  the callback, and a Curve leg that reports nothing.
