const fs = require("fs");
const path = require("path");
const { serialize, bn } = require("./units");
const STATUS = new Set([
  "DISCOVERED",
  "SIMULATED",
  "SUBMITTED",
  "INCLUDED",
  "REVERTED",
  "DROPPED",
]);
const ALLOWED = {
  DISCOVERED: ["SIMULATED", "DROPPED"],
  SIMULATED: ["SUBMITTED", "DROPPED"],
  SUBMITTED: ["INCLUDED", "REVERTED", "DROPPED"],
  INCLUDED: [],
  REVERTED: [],
  DROPPED: [],
};
// Every write appends JSON plus a newline and fsyncs before it is
// acknowledged. A final line without its newline is a write that crashed
// mid-append and was never acknowledged: skip it. Corruption anywhere else
// is not a torn write and must stop startup.
function readJournal(text, stats = {}) {
  const lines = text.split("\n");
  if (!text.endsWith("\n") && lines[lines.length - 1] !== "") {
    lines.pop();
    stats.tornWrites = (stats.tornWrites || 0) + 1;
  }
  return lines.filter(Boolean).map((line) => JSON.parse(line));
}
// Every rejected screening candidate becomes a DROPPED row, so a multi-day
// PAPER run writes millions of them. Only rows that can still matter stay in
// memory: anything signed (txHash/nonce) or still in flight is always kept.
// Old unsigned DROPPED rows and old PAPER simulations are evicted beyond
// maxRetained, and their share of summary() is kept in running aggregates.
// The journal file itself is unchanged and remains the full record.
const EVICT_AFTER_MS = 3600000;
function evictable(r, now) {
  if (
    r.txHash ||
    r.nonce !== undefined ||
    !(r.updatedAt < now - EVICT_AFTER_MS)
  )
    return false;
  return (
    r.status === "DROPPED" || (r.mode === "PAPER" && r.status === "SIMULATED")
  );
}
class TradeLedger {
  constructor({
    file = path.resolve(
      process.env.EXECUTION_LEDGER_PATH || "runtime/executions.jsonl"
    ),
    persist,
    maxRetained = Number(process.env.EXECUTION_LEDGER_MAX_RETAINED) || 20000,
  } = {}) {
    this.file = file;
    this.persist = persist;
    this.records = new Map();
    this.maxRetained = maxRetained;
    this.tornWrites = 0;
    this.archived = { total: 0, reasons: {}, groups: {} };
    this.queued = [];
    this.flushing = Promise.resolve(0);
    if (file && fs.existsSync(file))
      for (const row of readJournal(fs.readFileSync(file, "utf8"), this))
        this.records.set(row.id, row);
    this.evict();
  }
  // Drop the oldest evictable rows (Map order is first-write order) down to
  // 90% of the cap, so eviction runs rarely rather than on every write.
  evict(now = Date.now()) {
    if (this.records.size <= this.maxRetained) return 0;
    const target = Math.floor(this.maxRetained * 0.9);
    let evicted = 0;
    for (const [id, r] of this.records) {
      if (this.records.size <= target) break;
      if (!evictable(r, now)) continue;
      this.archive(r);
      this.records.delete(id);
      evicted++;
    }
    return evicted;
  }
  // Fold in rows from the database at startup, keeping the newer copy of each.
  // A missing row that is already evictable is skipped rather than inserted:
  // it may be one the journal load just archived, and inserting it would
  // count it twice in summary() when it is evicted again.
  merge(rows, now = Date.now()) {
    for (const row of rows) {
      const local = this.records.get(row.id);
      if (local ? local.updatedAt < row.updatedAt : !evictable(row, now))
        this.records.set(row.id, row);
    }
    this.evict(now);
  }
  archive(r) {
    const a = this.archived;
    a.total++;
    if (r.reason) a.reasons[r.reason] = (a.reasons[r.reason] || 0) + 1;
    if (
      r.mode === "PAPER" &&
      r.status === "SIMULATED" &&
      r.borrowToken &&
      r.economics?.expectedNetProfit !== undefined
    ) {
      const g =
        a.groups[r.borrowToken] ||
        (a.groups[r.borrowToken] = { token: r.token, expectedPaperNet: bn(0) });
      g.expectedPaperNet = g.expectedPaperNet.add(
        r.economics.expectedNetProfit
      );
    }
  }
  async write(record) {
    const previous = this.records.get(record.id);
    if (!STATUS.has(record.status)) throw new Error("Unknown trade status");
    if (
      previous &&
      previous.status !== record.status &&
      !ALLOWED[previous.status]?.includes(record.status)
    )
      throw new Error("Invalid trade lifecycle");
    const row = serialize({ ...previous, ...record, updatedAt: Date.now() });
    // Database persistence succeeds before the durable local journal. Refuse
    // signing/submission if either storage write fails.
    if (this.persist) await this.persist(row);
    this.append([row]);
    this.records.set(row.id, row);
    if (this.records.size > this.maxRetained) this.evict();
    return row;
  }
  // Every row in one write and one fsync.
  append(rows) {
    if (!this.file || !rows.length) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(this.file, "a", 0o600);
    try {
      fs.writeSync(fd, rows.map((row) => JSON.stringify(row) + "\n").join(""));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  // A scan rejects dozens of candidates per block, and each becomes a new
  // DROPPED row. Those rows are evidence, never trade state, so the scan
  // queues them instead of waiting on a database write and an fsync for each
  // one; flush() writes the batch afterwards. Trade rows (anything that can
  // lead to signing) still go through write() and are durable before it
  // returns. Queued rows not yet flushed are lost if the process dies.
  queueDropped(record) {
    if (record.status !== "DROPPED" || this.records.has(record.id))
      throw new Error("Only new DROPPED rows can be queued");
    const row = serialize({ ...record, updatedAt: Date.now() });
    this.queued.push(row);
    return row;
  }
  // Flushes run one after another, in queue order. A database failure still
  // journals the batch locally, then rejects so the caller can report it.
  flush() {
    const rows = this.queued.splice(0);
    this.flushing = this.flushing
      .catch(() => {})
      .then(async () => {
        if (!rows.length) return 0;
        let failure = null;
        if (this.persist)
          for (const row of rows)
            try {
              await this.persist(row);
            } catch (err) {
              failure ||= err;
            }
        this.append(rows);
        for (const row of rows) this.records.set(row.id, row);
        if (this.records.size > this.maxRetained) this.evict();
        if (failure) throw failure;
        return rows.length;
      });
    return this.flushing;
  }
  recent(limit = 100) {
    return [...this.records.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }
  // LIVE intent is written as SUBMITTED before any relay call, so a LIVE
  // DISCOVERED/SIMULATED record found at startup was never sent. PAPER rows
  // are evidence and stay as recorded.
  async expireUnsubmitted(reason = "restarted_before_submission") {
    const expired = [];
    for (const r of [...this.records.values()])
      if (r.mode === "LIVE" && ["DISCOVERED", "SIMULATED"].includes(r.status))
        expired.push(await this.write({ ...r, status: "DROPPED", reason }));
    return expired;
  }
  // Called several times per block: filter before sorting, never sort the
  // whole ledger.
  pending() {
    return [...this.records.values()]
      .filter((r) => r.mode === "LIVE" && r.status === "SUBMITTED")
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  // Consecutive losing LIVE settlements, newest first, among those updated
  // at or after `since` (the moment LIVE was last started). A revert always
  // costs gas, so it counts as a loss even without settled accounting.
  lossStreak(since = 0) {
    const settled = [...this.records.values()]
      .filter(
        (r) =>
          r.mode === "LIVE" &&
          (r.status === "INCLUDED" || r.status === "REVERTED") &&
          r.updatedAt >= since
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
    let streak = 0;
    for (const r of settled) {
      const lost =
        r.status === "REVERTED" ||
        (r.realizedNetNative !== undefined && bn(r.realizedNetNative).lt(0));
      if (!lost) break;
      streak++;
    }
    return streak;
  }
  dailyLossNative(now = Date.now()) {
    let sum = bn(0);
    for (const r of this.records.values())
      if (
        r.mode === "LIVE" &&
        r.updatedAt > now - 86400000 &&
        r.realizedNetNative
      ) {
        const p = bn(r.realizedNetNative);
        if (p.lt(0)) sum = sum.sub(p);
      }
    return sum;
  }
  summary() {
    const groups = {};
    const errors = {};
    const reasons = { ...this.archived.reasons };
    for (const [key, g] of Object.entries(this.archived.groups))
      groups[key] = {
        token: g.token,
        borrowToken: key,
        expectedPaperNet: g.expectedPaperNet,
        realizedNet: bn(0),
        realizedGasNative: bn(0),
        included: 0,
        reverted: 0,
      };
    for (const r of this.records.values()) {
      if (r.reason) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
      if (!r.borrowToken) continue;
      const key = r.borrowToken;
      const group =
        groups[key] ||
        (groups[key] = {
          token: r.token,
          borrowToken: key,
          expectedPaperNet: bn(0),
          realizedNet: bn(0),
          realizedGasNative: bn(0),
          included: 0,
          reverted: 0,
        });
      if (r.mode === "PAPER" && r.status === "SIMULATED")
        group.expectedPaperNet = group.expectedPaperNet.add(
          r.economics.expectedNetProfit
        );
      if (
        r.mode === "LIVE" &&
        ["INCLUDED", "REVERTED"].includes(r.status) &&
        r.realizedNetProfit !== undefined
      ) {
        group.realizedNet = group.realizedNet.add(r.realizedNetProfit);
        group.realizedGasNative = group.realizedGasNative.add(
          r.actualGasCostNative
        );
        group[r.status === "INCLUDED" ? "included" : "reverted"]++;
        if (r.predictionError !== undefined)
          (errors[key] || (errors[key] = [])).push(bn(r.predictionError));
      }
    }
    const accuracy = {};
    for (const [key, values] of Object.entries(errors)) {
      values.sort((a, b) => (a.lt(b) ? -1 : 1));
      accuracy[key] = {
        samples: values.length,
        mean: values.reduce((s, v) => s.add(v), bn(0)).div(values.length),
        median: values[Math.floor(values.length / 2)],
        p95: values[
          Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1)
        ],
      };
    }
    return serialize({
      tokens: groups,
      accuracy,
      rejectionReasons: reasons,
      total: this.records.size + this.archived.total,
      pending: this.pending().length,
    });
  }
}
module.exports = { TradeLedger, readJournal };
