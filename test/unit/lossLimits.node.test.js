const test = require("node:test"),
  assert = require("node:assert/strict");
const { TradeLedger } = require("../../server/bot/tradeLedger");
const { TradingStateMachine } = require("../../server/bot/stateMachine");
const {
  lossLimitStatus,
  assertWithinLossLimits,
} = require("../../server/bot/lossLimits");

const profile = { maxDailyLossNative: "1", maxConsecutiveLosses: 3 };
let n = 0;
// Settlements land blocks apart; give each write its own millisecond.
const realNow = Date.now;
let clock = realNow();
Date.now = () => (clock += 10);
test.after(() => (Date.now = realNow));
async function settle(ledger, status, realizedNetNative) {
  const id = "t" + n++;
  await ledger.write({
    id,
    mode: "LIVE",
    status: "SIMULATED",
    txHash: "0x" + n,
    nonce: n,
  });
  await ledger.write({ id, status: "SUBMITTED" });
  return ledger.write({
    id,
    status,
    ...(realizedNetNative ? { realizedNetNative } : {}),
  });
}
// A LIVE_RUNNING state without the paper-only policy check.
function liveState(liveSince = 0) {
  const state = new TradingStateMachine();
  state.state = "LIVE_RUNNING";
  state.liveSince = liveSince;
  return state;
}

test("the loss streak counts consecutive losing LIVE settlements and a win ends it", async () => {
  const ledger = new TradeLedger({ file: null });
  await settle(ledger, "REVERTED");
  await settle(ledger, "INCLUDED", "-1000");
  assert.equal(ledger.lossStreak(), 2);
  await settle(ledger, "INCLUDED", "5");
  assert.equal(ledger.lossStreak(), 0);
  await settle(ledger, "INCLUDED", "-1");
  assert.equal(ledger.lossStreak(), 1);
  // PAPER rows never count.
  await ledger.write({
    id: "p",
    mode: "PAPER",
    status: "SIMULATED",
    realizedNetNative: "-9",
  });
  assert.equal(ledger.lossStreak(), 1);
});

test("consecutive losses pause LIVE and block signing; a re-arm starts a fresh streak", async () => {
  const ledger = new TradeLedger({ file: null }),
    state = liveState();
  for (let i = 0; i < 2; i++) await settle(ledger, "REVERTED");
  assert.equal(
    assertWithinLossLimits({ ledger, profile, state }).consecutiveLosses,
    2
  );
  await settle(ledger, "REVERTED");
  assert.throws(
    () => assertWithinLossLimits({ ledger, profile, state }),
    /Consecutive loss limit reached/
  );
  assert.equal(state.state, "PAUSED");
  assert.equal(state.canSign(), false);
  // A later LIVE start only counts settlements from then on.
  const rearmed = liveState(Date.now());
  assert.equal(
    lossLimitStatus({ ledger, profile, state: rearmed }).canTrade,
    true
  );
});

test("the daily loss limit blocks without needing a streak", async () => {
  const ledger = new TradeLedger({ file: null }),
    state = liveState();
  await settle(ledger, "INCLUDED", "-600000000000000000");
  await settle(ledger, "INCLUDED", "1");
  await settle(ledger, "INCLUDED", "-400000000000000000");
  const status = lossLimitStatus({ ledger, profile, state });
  assert.equal(status.consecutiveLosses, 1);
  assert.equal(status.dailyLossNative, "1.0");
  assert.throws(
    () => assertWithinLossLimits({ ledger, profile, state }),
    /Daily loss limit reached/
  );
  // The daily limit lapses on its own, so it does not pause the bot.
  assert.equal(state.state, "LIVE_RUNNING");
});

test("starting LIVE records when the streak starts counting", () => {
  const saved = process.env.PAPER_ONLY;
  process.env.PAPER_ONLY = "false";
  try {
    const state = new TradingStateMachine();
    state.state = "LIVE_ARMED";
    state.armedUntil = Date.now() + 60000;
    const before = Date.now();
    state.live();
    assert.ok(state.liveSince > before);
    assert.equal(state.snapshot().liveSince, state.liveSince);
  } finally {
    if (saved === undefined) delete process.env.PAPER_ONLY;
    else process.env.PAPER_ONLY = saved;
  }
});
