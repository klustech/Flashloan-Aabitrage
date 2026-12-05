const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("fs"),
  os = require("os"),
  path = require("path");
const { TradeLedger } = require("../../server/bot/tradeLedger");

const HOUR = 3600000,
  TOKEN = "0x0000000000000000000000000000000000000001";
async function fill(ledger) {
  for (let i = 0; i < 30; i++)
    await ledger.write({
      id: "drop" + i,
      mode: i % 2 ? "LIVE" : "PAPER",
      status: "DROPPED",
      reason: "exact_screen_not_profitable",
      borrowToken: TOKEN,
    });
  for (let i = 0; i < 3; i++)
    await ledger.write({
      id: "paper" + i,
      mode: "PAPER",
      status: "SIMULATED",
      borrowToken: TOKEN,
      economics: { expectedNetProfit: "100" },
    });
  await ledger.write({
    id: "sent",
    mode: "LIVE",
    status: "SIMULATED",
    txHash: "0xabc",
    nonce: 7,
    borrowToken: TOKEN,
  });
  await ledger.write({ id: "sent", status: "SUBMITTED" });
  await ledger.write({
    id: "lostAfterSend",
    mode: "LIVE",
    status: "SIMULATED",
    txHash: "0xdef",
    nonce: 8,
  });
  await ledger.write({ id: "lostAfterSend", status: "SUBMITTED" });
  await ledger.write({
    id: "lostAfterSend",
    status: "DROPPED",
    reason: "private_bundle_not_included",
  });
}

test("old unsigned rows are evicted beyond the cap; signed rows and summary totals survive", async () => {
  const ledger = new TradeLedger({ file: null, maxRetained: 1000 });
  await fill(ledger);
  const before = ledger.summary();
  ledger.maxRetained = 10;
  // Nothing is evicted while rows are fresh: they may still be in flight.
  assert.equal(ledger.evict(), 0);
  assert.ok(ledger.evict(Date.now() + 2 * HOUR) > 0);
  assert.ok(ledger.records.size <= 10);
  for (const id of ["sent", "lostAfterSend"])
    assert.ok(ledger.records.has(id), id);
  assert.deepEqual(
    ledger.pending().map((r) => r.id),
    ["sent"]
  );
  const after = ledger.summary();
  assert.equal(after.total, before.total);
  assert.deepEqual(after.rejectionReasons, before.rejectionReasons);
  assert.equal(
    after.tokens[TOKEN].expectedPaperNet,
    before.tokens[TOKEN].expectedPaperNet
  );
});

test("a journal reload stays bounded and keeps signed rows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-")),
    file = path.join(dir, "executions.jsonl");
  const realNow = Date.now;
  try {
    Date.now = () => realNow() - 3 * HOUR; // rows written three hours ago
    await fill(new TradeLedger({ file, maxRetained: 1000 }));
    Date.now = realNow;
    const reloaded = new TradeLedger({ file, maxRetained: 10 });
    assert.ok(reloaded.records.size <= 10);
    assert.ok(
      reloaded.records.has("sent") && reloaded.records.has("lostAfterSend")
    );
    assert.equal(reloaded.summary().total, 35);
  } finally {
    Date.now = realNow;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("daily loss counts only LIVE losses from the last 24 hours", async () => {
  const ledger = new TradeLedger({ file: null });
  await ledger.write({
    id: "a",
    mode: "LIVE",
    status: "SIMULATED",
    txHash: "0x1",
    nonce: 1,
    realizedNetNative: "-5",
  });
  await ledger.write({
    id: "b",
    mode: "LIVE",
    status: "SIMULATED",
    txHash: "0x2",
    nonce: 2,
    realizedNetNative: "3",
  });
  await ledger.write({
    id: "c",
    mode: "PAPER",
    status: "SIMULATED",
    realizedNetNative: "-100",
  });
  assert.equal(ledger.dailyLossNative().toString(), "5");
  assert.equal(ledger.dailyLossNative(Date.now() + 25 * HOUR).toString(), "0");
});

test("a database merge keeps newer copies and does not re-count archived rows", async () => {
  const ledger = new TradeLedger({ file: null, maxRetained: 1000 });
  await fill(ledger);
  ledger.maxRetained = 10;
  const later = Date.now() + 2 * HOUR;
  const dbRows = [...ledger.records.values()].map((r) => ({ ...r }));
  ledger.evict(later);
  const total = ledger.summary().total;
  dbRows.push({
    ...dbRows.find((r) => r.id === "sent"),
    status: "INCLUDED",
    updatedAt: later,
  });
  ledger.merge(dbRows, later);
  assert.equal(ledger.records.get("sent").status, "INCLUDED");
  assert.equal(ledger.summary().total, total);
  assert.ok(ledger.records.size <= 10);
});
