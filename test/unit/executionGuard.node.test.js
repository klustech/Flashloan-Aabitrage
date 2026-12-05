// Each guard condition on its own: a valid trade passes, and changing exactly
// one field makes it refuse with that condition's reason.
const test = require("node:test"),
  assert = require("node:assert/strict");
const { executionGuard } = require("../../server/risk/executionGuard");

const USDC = "0x00000000000000000000000000000000000000a1",
  WETH = "0x00000000000000000000000000000000000000b2";
const NOW = 1_000_000_000_000,
  HEAD = 100;
const leg = (tokenIn, tokenOut, i) => ({
  poolAddress: `0x${String(i).padStart(40, "0")}`,
  tokenIn,
  tokenOut,
  tokenInDecimals: tokenIn === USDC ? 6 : 18,
  tokenOutDecimals: tokenOut === USDC ? 6 : 18,
  stateBlock: HEAD,
  stateTimestamp: NOW - 1000,
});
function valid() {
  return {
    route: {
      chainId: 1,
      borrowToken: USDC,
      legs: [leg(USDC, WETH, 1), leg(WETH, USDC, 2)],
    },
    quote: { stateBlock: HEAD, quotedAt: NOW - 1000 },
    economics: { profitable: true, estimatedGasUnits: "400000" },
    profile: {
      chainId: 1,
      maxRouteHops: 3,
      maxGasUnits: 1_000_000,
      maxQuoteAgeMs: 5000,
      maxPoolStateAgeMs: 5000,
    },
    head: HEAD,
    now: NOW,
  };
}
const withLeg = (i, change) => (c) => {
  c.route.legs[i] = { ...c.route.legs[i], ...change };
};

test("a fresh, in-scope, profitable cycle passes, including a checksummed borrow token", () => {
  assert.equal(executionGuard(valid()), true);
  const c = valid();
  c.route.borrowToken = USDC.toUpperCase().replace("0X", "0x");
  assert.equal(executionGuard(c), true);
});

const cases = {
  "an aborted signal": [(c) => (c.signal = { aborted: true }), /Aborted/],
  "another chain": [(c) => (c.route.chainId = 5), /outside production scope/],
  "too many hops": [
    (c) => c.route.legs.splice(1, 0, leg(WETH, WETH, 3), leg(WETH, WETH, 4)),
    /outside production scope/,
  ],
  "an unprofitable trade": [
    (c) => (c.economics.profitable = false),
    /below minimum/,
  ],
  "gas above the ceiling": [
    (c) => (c.economics.estimatedGasUnits = "1000001"),
    /Gas units exceed/,
  ],
  "a quote from another block": [
    (c) => (c.quote.stateBlock = HEAD - 1),
    /Quote state is stale/,
  ],
  "an expired quote": [(c) => (c.quote.quotedAt = NOW - 5001), /Quote expired/],
  "a leg without a pool": [
    withLeg(0, { poolAddress: undefined }),
    /Pool state missing\/stale/,
  ],
  "a leg without tokenOut": [
    withLeg(1, { tokenOut: "" }),
    /Pool state missing\/stale/,
  ],
  "a leg read at another block": [
    withLeg(1, { stateBlock: HEAD - 1 }),
    /Pool state missing\/stale/,
  ],
  "a leg read too long ago": [
    withLeg(0, { stateTimestamp: NOW - 5001 }),
    /Pool state missing\/stale/,
  ],
  "a leg without decimals": [
    withLeg(1, { tokenOutDecimals: undefined }),
    /Missing token decimals/,
  ],
  "fractional decimals": [
    withLeg(0, { tokenInDecimals: 6.5 }),
    /Missing token decimals/,
  ],
  "a cycle that starts elsewhere": [
    (c) => (c.route.borrowToken = WETH),
    /Invalid cycle/,
  ],
  "a cycle that ends elsewhere": [
    withLeg(1, { tokenOut: WETH }),
    /Invalid cycle/,
  ],
};
for (const [name, [mutate, reason]] of Object.entries(cases))
  test(`refuses ${name}`, () => {
    const c = valid();
    mutate(c);
    assert.throws(() => executionGuard(c), reason);
  });

test("limits are inclusive at their exact boundary", () => {
  const c = valid();
  c.economics.estimatedGasUnits = "1000000";
  c.quote.quotedAt = NOW - 5000;
  c.route.legs[0].stateTimestamp = NOW - 5000;
  c.route.legs.splice(1, 0, leg(WETH, WETH, 3)); // three hops
  assert.equal(executionGuard(c), true);
});
