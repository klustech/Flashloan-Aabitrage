// The post-block scan spends its budget on RPC round trips. These tests pin
// the calls it no longer makes: V2 quotes from reserves already read at the
// pinned block, pool identity checked once per pool, rejection rows written
// after the scan, and no native conversion for a route that is already
// unprofitable.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { utils } = require("ethers");
const { SimulatedDexChain } = require("../../scripts/lib/simulatedDexChain");
const { createAdapters } = require("../../server/dex");
const { edge } = require("../../server/market/poolRegistry");
const { TradeLedger } = require("../../server/bot/tradeLedger");
const { Coordinator } = require("../../server/bot/coordinator");
const { bn } = require("../../server/bot/units");
const { run } = require("../../scripts/scan-latency-benchmark");

function setup() {
  const chain = new SimulatedDexChain({ latencyMs: 0 });
  const { registry } = chain.advance(100);
  const adapters = createAdapters(chain.provider, chain.profile);
  const v2 = registry.values().filter((p) => p.protocolVersion === 2);
  const v3 = registry.values().filter((p) => p.protocolVersion === 3);
  return { chain, registry, adapters, v2, v3 };
}

test("V2 quotes from reserves read at the quoted block equal the router's answer without asking it", async () => {
  const { chain, adapters, v2 } = setup();
  for (const pool of v2)
    for (const tokenIn of [pool.token0, pool.token1]) {
      const leg = edge(pool, tokenIn);
      const adapter = adapters[pool.dex];
      const reserveIn = bn(leg.reserveIn);
      for (const amount of [
        bn(1),
        reserveIn.div(1_000_000),
        reserveIn.div(100),
        reserveIn.mul(3),
      ]) {
        const stale = { ...leg, stateBlock: 99 };
        chain.resetCounts();
        const local = await adapter.quoteExactInput(leg, amount, 100);
        const localCalls = chain.calls["v2.getAmountsOut"] || 0;
        const router = await adapter.quoteExactInput(stale, amount, 100);
        assert.equal(localCalls, 0);
        assert.equal(chain.calls["v2.getAmountsOut"], 1);
        assert.equal(local.toString(), router.toString());
        const out = local.div(2).add(1);
        assert.equal(
          (await adapter.quoteExactOutput(leg, out, 100)).toString(),
          (await adapter.quoteExactOutput(stale, out, 100)).toString()
        );
      }
      // The router reverts where the library does; so does the local path.
      await assert.rejects(
        adapter.quoteExactOutput(leg, leg.reserveOut, 100),
        /INSUFFICIENT_LIQUIDITY/
      );
      await assert.rejects(
        adapter.quoteExactInput(leg, 0, 100),
        /INSUFFICIENT_INPUT_AMOUNT/
      );
    }
});

test("pool identity is checked once per pool and once per venue, not once per block", async () => {
  const { chain, adapters, v2, v3 } = setup();
  const quoteAll = async (blockTag) => {
    for (const pool of [...v2, ...v3])
      await adapters[pool.dex].quoteExactInput(
        edge(pool, pool.token0),
        bn(10).pow(6),
        blockTag
      );
  };
  chain.resetCounts();
  await quoteAll(100);
  assert.equal(chain.calls["v2.getPair"], v2.length);
  assert.equal(chain.calls["v3.getPool"], v3.length);
  // One router check per V2 venue; one router and one quoter check per V3 venue.
  assert.equal(chain.calls["v2.factory"], 2);
  assert.equal(chain.calls["v3.routerFactory"], 2);
  assert.equal(chain.calls["v3.factory"], 2);
  chain.resetCounts();
  await quoteAll(101);
  await quoteAll(102);
  for (const method of [
    "v2.getPair",
    "v2.factory",
    "v3.getPool",
    "v3.routerFactory",
    "v3.factory",
  ])
    assert.equal(chain.calls[method] || 0, 0, method);
});

test("concurrent first checks share one request and a failed check is retried", async () => {
  const { chain, adapters, v3 } = setup();
  const pool = v3[0],
    leg = edge(pool, pool.token0);
  chain.resetCounts();
  await Promise.all(
    Array.from({ length: 5 }, () => adapters[pool.dex].validatePool(leg, 100))
  );
  assert.equal(chain.calls["v3.getPool"], 1);
  const wrong = {
    ...leg,
    poolAddress: utils.getAddress("0x" + "ab".repeat(20)),
  };
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      adapters[pool.dex].validatePool(wrong, 100),
      /Exact V3 pool mismatch/
    );
  assert.equal(chain.calls["v3.getPool"], 3);
});

test("queued rejection rows are written in one batch after the scan", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-batch-"));
  try {
    const file = path.join(dir, "executions.jsonl"),
      persisted = [];
    const ledger = new TradeLedger({
      file,
      persist: async (row) => persisted.push(row.id),
    });
    const fsyncs = [];
    const realFsync = fs.fsyncSync;
    fs.fsyncSync = (fd) => {
      fsyncs.push(fd);
      return realFsync(fd);
    };
    try {
      for (let i = 0; i < 5; i++)
        ledger.queueDropped({ id: `r${i}`, status: "DROPPED", reason: "x" });
      assert.equal(ledger.records.size, 0);
      assert.equal(persisted.length, 0);
      assert.equal(await ledger.flush(), 5);
    } finally {
      fs.fsyncSync = realFsync;
    }
    assert.equal(fsyncs.length, 1);
    assert.deepEqual(persisted, ["r0", "r1", "r2", "r3", "r4"]);
    assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 5);
    assert.equal(ledger.summary().rejectionReasons.x, 5);
    assert.equal(await ledger.flush(), 0);
    assert.throws(
      () => ledger.queueDropped({ id: "r0", status: "DROPPED" }),
      /Only new DROPPED rows/
    );
    assert.throws(
      () => ledger.queueDropped({ id: "s", status: "SIMULATED" }),
      /Only new DROPPED rows/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a database failure still journals queued rows locally and is reported", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-batch-"));
  try {
    const file = path.join(dir, "executions.jsonl");
    let down = true;
    const ledger = new TradeLedger({
      file,
      persist: async () => {
        if (down) throw new Error("Execution database unavailable");
      },
    });
    ledger.queueDropped({ id: "a", status: "DROPPED" });
    await assert.rejects(ledger.flush(), /database unavailable/);
    assert.ok(ledger.records.has("a"));
    // A failed flush does not block the next one.
    down = false;
    ledger.queueDropped({ id: "b", status: "DROPPED" });
    assert.equal(await ledger.flush(), 1);
    assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an unprofitable route is rejected before its profit is converted to ETH", async () => {
  const c = Object.create(Coordinator.prototype);
  let conversions = 0;
  const A = "0x0000000000000000000000000000000000000001";
  Object.assign(c, {
    profile: {
      borrowSymbols: ["DAI"],
      tokens: { DAI: A },
      borrowLimits: { DAI: { minProfit: "1", minAmount: "1", maxAmount: "9" } },
    },
    tokens: { parse: (_t, v) => bn(v) },
    flashloan: { fee: () => bn(0) },
    quoter: {
      quoteRoute: async (route, amount) => ({
        route,
        borrowAmount: bn(amount),
        expectedFinalAmount: bn(amount),
      }),
    },
    converter: () => ({
      toNative: async (x) => {
        conversions++;
        return x;
      },
    }),
  });
  await assert.rejects(
    c.evaluate(
      { borrowToken: A, legs: [{}, {}] },
      bn(5),
      { premiumBps: 9 },
      {
        number: 1,
      }
    ),
    /Not profitable after premium/
  );
  assert.equal(conversions, 0);
});

test("a scan with fresh pool state never asks a V2 router for a quote", async () => {
  const report = await run({ latencyMs: 0, dbMs: 0, blocks: 3 });
  for (const r of report.results) {
    assert.equal(r.calls["v2.getAmountsOut"] || 0, 0);
    assert.equal(r.calls["v2.getAmountsIn"] || 0, 0);
    assert.ok(r.screened > 0);
  }
  // Warm blocks repeat no identity checks for pools already seen.
  const last = report.results.at(-1).calls;
  assert.equal(last["v2.factory"] || 0, 0);
  assert.equal(last["v3.routerFactory"] || 0, 0);
});
