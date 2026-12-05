// Evidence for the economic thresholds, from the execution ledger.
//
// Each rejected candidate records why it failed and, where it was priced, the
// amounts that decided it (see Coordinator#reject). This report asks of those
// rows what each threshold costs:
//   - the minimum-profit floor: candidates whose expected net (or, rejected
//     before gas, whose gross) cleared a lower floor;
//   - the builder share: candidates that the builder payment alone rejected;
//   - the flash-loan fee: candidates that only a cheaper lender could rescue.
// Trades that reached a relay add what PAPER cannot: how often bundles were
// included, and how far realized profit fell from the prediction.
//
// A row is one candidate at one block. A price gap that lasts several blocks
// is counted once per block, so the report gives distinct routes beside rows.
const { utils } = require("ethers");
const { bn } = require("./units");

// Alternative floors, as fractions of each row's own floor (basis points).
const FLOOR_FACTORS_BPS = [0, 1000, 2500, 5000, 10000];
// Effective builder share buckets for inclusion rates (basis points).
const SHARE_BUCKET_BPS = 500;
// Rejections decided by expected net profit. Other rejections can carry
// profitable economics (a stale quote, a gas ceiling), and a lower floor
// would not have changed them.
const NET_REASONS = new Set([
  "exact_screen_not_profitable",
  "no_profitable_exact_size",
  "Net profit below minimum",
]);

const amount = (value) => {
  try {
    return value === undefined || value === null ? null : bn(value);
  } catch {
    return null;
  }
};

function counter() {
  return { rows: 0, routes: new Set() };
}
function count(c, routeId) {
  c.rows++;
  if (routeId !== undefined) c.routes.add(String(routeId));
}
function sum(c, routeId, value) {
  count(c, routeId);
  c.total = (c.total || bn(0)).add(value);
}

class ThresholdReport {
  constructor({ since = 0, mode = null } = {}) {
    this.since = Number(since) || 0;
    this.mode = mode;
    this.tokens = new Map();
    this.trades = new Map();
    this.rows = 0;
    this.ignored = 0;
  }
  token(row) {
    const symbol = row.token?.symbol || row.borrowToken || "unknown";
    if (!this.tokens.has(symbol))
      this.tokens.set(symbol, {
        symbol,
        decimals: Number.isInteger(row.token?.decimals)
          ? row.token.decimals
          : 18,
        rejected: 0,
        reasons: new Map(),
        lossBeforeFee: counter(),
        belowFlashFee: new Map(),
        marginalBelowFee: new Map(),
        grossFloor: new Map(FLOOR_FACTORS_BPS.map((k) => [k, counter()])),
        grossBelowFloor: counter(),
        netPriced: counter(),
        netFloor: new Map(FLOOR_FACTORS_BPS.map((k) => [k, counter()])),
        netBelowFloor: counter(),
        builderOnly: counter(),
        costsExceedGross: counter(),
      });
    return this.tokens.get(symbol);
  }
  add(row) {
    if (!row || typeof row !== "object" || !row.id) return this.ignored++;
    if (this.mode && row.mode !== this.mode) return this.ignored++;
    if (this.since && Number(row.discoveredAt || 0) < this.since)
      return this.ignored++;
    this.rows++;
    // Trade rows are rewritten at each status change: keep the latest.
    if (row.status !== "DROPPED" || this.trades.has(row.id)) {
      this.trades.set(row.id, row);
      return;
    }
    this.rejected(row);
  }
  rejected(row) {
    const t = this.token(row),
      route = row.candidateId ?? row.route?.id,
      reason = String(row.reason || "unknown"),
      e = row.economics || {};
    t.rejected++;
    if (!t.reasons.has(reason)) t.reasons.set(reason, counter());
    count(t.reasons.get(reason), route);
    const source = e.flashloanSource || row.marginal?.flashloanSource || "aave";
    if (reason === "marginal_spread_below_premium") {
      if (!t.marginalBelowFee.has(source))
        t.marginalBelowFee.set(source, counter());
      count(t.marginalBelowFee.get(source), route);
      return;
    }
    const floor = amount(e.minimumRequiredProfit),
      net = amount(e.expectedNetProfit),
      gross = amount(e.grossProfit);
    if (reason === "loss_before_flash_fee")
      return count(t.lossBeforeFee, route);
    if (reason === "below_flash_fee") {
      if (!t.belowFlashFee.has(source)) t.belowFlashFee.set(source, counter());
      return count(t.belowFlashFee.get(source), route);
    }
    if (!floor) return;
    if (net && NET_REASONS.has(reason)) {
      // Priced net of gas and builder payment: the floor and the builder
      // share are the only thresholds between it and a trade.
      count(t.netPriced, route);
      for (const k of FLOOR_FACTORS_BPS)
        if (net.gt(0) && net.gte(floor.mul(k).div(10000)))
          sum(t.netFloor.get(k), route, net);
      if (net.gt(0) && net.lt(floor)) sum(t.netBelowFloor, route, net);
      const builder = amount(e.estimatedBuilderPaymentBorrowToken) || bn(0),
        withoutBuilder = net.add(builder);
      if (
        builder.gt(0) &&
        (net.lte(0) || net.lt(floor)) &&
        withoutBuilder.gt(0) &&
        withoutBuilder.gte(floor)
      )
        sum(t.builderOnly, route, withoutBuilder);
      if (withoutBuilder.lte(0)) count(t.costsExceedGross, route);
    } else if (gross && reason === "below_min_profit") {
      // Rejected before gas was priced: a lower floor only lets it reach
      // the gas check, so these are an upper bound.
      count(t.grossBelowFloor, route);
      for (const k of FLOOR_FACTORS_BPS)
        if (gross.gt(floor.mul(k).div(10000)))
          sum(t.grossFloor.get(k), route, gross);
    }
  }
  tradeSummary() {
    const byToken = new Map();
    for (const row of this.trades.values()) {
      const symbol = row.token?.symbol || row.borrowToken || "unknown";
      if (!byToken.has(symbol))
        byToken.set(symbol, {
          decimals: Number.isInteger(row.token?.decimals)
            ? row.token.decimals
            : 18,
          statuses: {},
          submitted: 0,
          included: 0,
          errors: [],
          shares: new Map(),
        });
      const s = byToken.get(symbol);
      s.statuses[row.status] = (s.statuses[row.status] || 0) + 1;
      const submitted = Boolean(row.submissions || row.txHash);
      if (!submitted) continue;
      s.submitted++;
      const landed = row.status === "INCLUDED" || row.status === "REVERTED";
      if (landed) s.included++;
      const error = amount(row.predictionError);
      if (row.status === "INCLUDED" && error) s.errors.push(error);
      const gross = amount(row.economics?.grossProfit),
        builder = amount(row.economics?.estimatedBuilderPaymentBorrowToken);
      if (gross?.gt(0) && builder) {
        const bucket =
          Math.floor(
            builder.mul(10000).div(gross).toNumber() / SHARE_BUCKET_BPS
          ) * SHARE_BUCKET_BPS;
        if (!s.shares.has(bucket))
          s.shares.set(bucket, { submitted: 0, landed: 0 });
        s.shares.get(bucket).submitted++;
        if (landed) s.shares.get(bucket).landed++;
      }
    }
    return byToken;
  }
  result() {
    const fmt = (value, decimals) => utils.formatUnits(value, decimals);
    const c = (x) => ({ rows: x.rows, routes: x.routes.size });
    const withTotal = (x, d) => ({
      ...c(x),
      expectedNet: fmt(x.total || 0, d),
    });
    const tokens = [...this.tokens.values()].map((t) => ({
      symbol: t.symbol,
      rejected: t.rejected,
      reasons: Object.fromEntries(
        [...t.reasons]
          .sort((a, b) => b[1].rows - a[1].rows)
          .map(([r, x]) => [r, c(x)])
      ),
      flashFee: {
        lossBeforeFee: c(t.lossBeforeFee),
        belowFee: Object.fromEntries(
          [...t.belowFlashFee].map(([s, x]) => [s, c(x)])
        ),
        marginalBelowFee: Object.fromEntries(
          [...t.marginalBelowFee].map(([s, x]) => [s, c(x)])
        ),
      },
      floor: {
        // Priced net of gas and builder: passes at floor x factor.
        net: {
          priced: c(t.netPriced),
          belowFloor: withTotal(t.netBelowFloor, t.decimals),
          passAtFactorBps: Object.fromEntries(
            [...t.netFloor].map(([k, x]) => [k, withTotal(x, t.decimals)])
          ),
        },
        // Rejected on gross before gas: reaches the gas check at floor x factor.
        grossUpperBound: {
          rejected: c(t.grossBelowFloor),
          reachGasCheckAtFactorBps: Object.fromEntries(
            [...t.grossFloor].map(([k, x]) => [
              k,
              { ...c(x), gross: fmt(x.total || 0, t.decimals) },
            ])
          ),
        },
      },
      builder: {
        rejectedByBuilderPaymentAlone: withTotal(t.builderOnly, t.decimals),
        costsExceedGrossBeforeBuilder: c(t.costsExceedGross),
      },
    }));
    const trades = [...this.tradeSummary()].map(([symbol, s]) => {
      const errors = s.errors;
      const total = errors.reduce((a, b) => a.add(b), bn(0));
      const worst = errors.reduce(
        (a, b) => (a === null || b.lt(a) ? b : a),
        null
      );
      return {
        symbol,
        statuses: s.statuses,
        submitted: s.submitted,
        landed: s.included,
        landedRate: s.submitted ? s.included / s.submitted : null,
        landedByBuilderShareBps: Object.fromEntries(
          [...s.shares].sort((a, b) => a[0] - b[0])
        ),
        predictionError: errors.length
          ? {
              trades: errors.length,
              mean: fmt(total.div(errors.length), s.decimals),
              worst: fmt(worst, s.decimals),
            }
          : null,
      };
    });
    return {
      rows: this.rows,
      ignored: this.ignored,
      floorFactorsBps: FLOOR_FACTORS_BPS,
      tokens,
      trades,
    };
  }
}

function formatReport(report) {
  const pct = (k) => `${Number(k) / 100}%`;
  const lines = [
    `${report.rows} ledger rows read (${report.ignored} outside the filter)`,
  ];
  for (const t of report.tokens) {
    lines.push("", `== ${t.symbol}: ${t.rejected} rejected candidates ==`);
    lines.push("Reasons (rows / distinct routes):");
    for (const [reason, x] of Object.entries(t.reasons))
      lines.push(`  ${reason}: ${x.rows} / ${x.routes}`);
    const fee = t.flashFee;
    lines.push(
      "Flash-loan fee:",
      `  loss before any fee: ${fee.lossBeforeFee.rows} / ${fee.lossBeforeFee.routes}`
    );
    for (const [s, x] of Object.entries(fee.belowFee))
      lines.push(`  gain below the ${s} fee: ${x.rows} / ${x.routes}`);
    for (const [s, x] of Object.entries(fee.marginalBelowFee))
      lines.push(
        `  marginal spread below the ${s} fee: ${x.rows} / ${x.routes}`
      );
    const net = t.floor.net;
    lines.push(
      `Minimum-profit floor, priced net of gas and builder (${net.priced.rows} rows):`,
      `  positive but below the floor: ${net.belowFloor.rows} / ${net.belowFloor.routes}, expected net ${net.belowFloor.expectedNet}`
    );
    for (const [k, x] of Object.entries(net.passAtFactorBps))
      lines.push(
        `  pass at floor x ${pct(k)}: ${x.rows} / ${x.routes}, expected net ${
          x.expectedNet
        }`
      );
    const gross = t.floor.grossUpperBound;
    lines.push(
      `Minimum-profit floor, rejected before gas (${gross.rejected.rows} rows; an upper bound):`
    );
    for (const [k, x] of Object.entries(gross.reachGasCheckAtFactorBps))
      lines.push(
        `  reach the gas check at floor x ${pct(k)}: ${x.rows} / ${
          x.routes
        }, gross ${x.gross}`
      );
    const b = t.builder;
    lines.push(
      "Builder share:",
      `  rejected by the builder payment alone: ${b.rejectedByBuilderPaymentAlone.rows} / ${b.rejectedByBuilderPaymentAlone.routes}, expected net without it ${b.rejectedByBuilderPaymentAlone.expectedNet}`,
      `  gas alone exceeds the gross: ${b.costsExceedGrossBeforeBuilder.rows} / ${b.costsExceedGrossBeforeBuilder.routes}`
    );
  }
  lines.push("", "== Submitted trades ==");
  if (!report.trades.some((t) => t.submitted))
    lines.push(
      "  none: inclusion and prediction error need LIVE submissions; PAPER signs nothing"
    );
  for (const t of report.trades) {
    if (!t.submitted) continue;
    lines.push(
      `  ${t.symbol}: ${t.landed}/${t.submitted} landed (${(
        t.landedRate * 100
      ).toFixed(1)}%)`
    );
    for (const [k, x] of Object.entries(t.landedByBuilderShareBps))
      lines.push(
        `    builder share ${pct(k)}+: ${x.landed}/${x.submitted} landed`
      );
    if (t.predictionError)
      lines.push(
        `    realized minus expected net over ${t.predictionError.trades} included: mean ${t.predictionError.mean}, worst ${t.predictionError.worst}`
      );
  }
  return lines.join("\n");
}

module.exports = { ThresholdReport, formatReport, FLOOR_FACTORS_BPS };
