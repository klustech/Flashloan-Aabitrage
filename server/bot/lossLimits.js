const { utils } = require("ethers");

// Feeds the consecutive_failures gauge and circuit_breaker_triggered_total
// counter that the Grafana dashboard and Prometheus alerts read.
let metrics;
const metric = (name) => {
  if (metrics === undefined)
    try {
      metrics = require("../metricsRegistry");
    } catch (_) {
      metrics = null;
    }
  return metrics?.[name];
};

// LIVE loss limits, derived from the execution ledger so that they cover
// both execution engines and survive restarts:
// - realized LIVE losses over the last 24 hours (MAX_DAILY_LOSS_ETH);
// - consecutive losing LIVE settlements since LIVE was last started
//   (MAX_CONSECUTIVE_LOSSES). Tripping this pauses trading; the operator
//   resumes and re-arms LIVE, which starts a fresh streak.
function lossLimitStatus({ ledger, profile, state }) {
  const dailyLoss = ledger.dailyLossNative();
  const maxDailyLoss = utils.parseEther(profile.maxDailyLossNative);
  const consecutiveLosses = ledger.lossStreak(state?.liveSince || 0);
  metric("consecutiveFailures")?.set(consecutiveLosses);
  const reason = dailyLoss.gte(maxDailyLoss)
    ? "Daily loss limit reached"
    : consecutiveLosses >= profile.maxConsecutiveLosses
    ? "Consecutive loss limit reached"
    : null;
  return {
    state: reason ? "TRIPPED" : "OK",
    canTrade: !reason,
    reason,
    dailyLossNative: utils.formatEther(dailyLoss),
    maxDailyLossNative: profile.maxDailyLossNative,
    consecutiveLosses,
    maxConsecutiveLosses: profile.maxConsecutiveLosses,
  };
}

function assertWithinLossLimits(context) {
  const status = lossLimitStatus(context);
  if (status.canTrade) return status;
  if (
    status.reason === "Consecutive loss limit reached" &&
    context.state?.state?.startsWith?.("LIVE")
  ) {
    context.state.pause(status.reason);
    metric("circuitBreakerTriggered")?.inc();
  }
  throw new Error(status.reason);
}

module.exports = { lossLimitStatus, assertWithinLossLimits };
