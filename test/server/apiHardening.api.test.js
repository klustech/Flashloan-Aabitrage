const { expect } = require("chai");
const request = require("supertest");

const KEY = "test-api-key";
const ENV = {
  MAINNET_RPC_URL: "http://localhost:8545",
  UNISWAP_ROUTER_ADDRESS: "0x0000000000000000000000000000000000000001",
  SUSHISWAP_ROUTER_ADDRESS: "0x0000000000000000000000000000000000000002",
  TOKENS_DAI: "0x0000000000000000000000000000000000000003",
  TOKENS_WETH: "0x0000000000000000000000000000000000000004",
};

describe("API hardening", () => {
  let app, redactUrls;
  before(() => {
    process.env.NODE_ENV = "test";
    process.env.API_KEY = KEY;
    for (const [k, v] of Object.entries(ENV)) process.env[k] ||= v;
    ({ app, redactUrls } = require("../../server/scripts/server"));
  });
  const get = (path) => request(app).get(path).set("x-api-key", KEY);
  const post = (path, body) =>
    request(app).post(path).set("x-api-key", KEY).send(body);

  it("a settings change keeps an operator pause in place", async () => {
    expect((await post("/api/trading/pause")).status).to.equal(200);
    expect(
      (await post("/api/settings", { pollingInterval: 30 })).status
    ).to.equal(200);
    expect((await get("/api/trading")).body.trading.state).to.equal("PAUSED");
  });

  it("a settings change drops LIVE to PAPER and leaves STOPPED/PAUSED alone", () => {
    const { tradingState } = require("../../server/bot/stateMachine");
    const saved = { state: tradingState.state, flag: process.env.PAPER_ONLY };
    try {
      delete process.env.PAPER_ONLY;
      tradingState.state = "LIVE_RUNNING";
      expect(tradingState.disarmLive().state).to.equal("PAPER");
      tradingState.state = "STOPPED";
      expect(tradingState.disarmLive().state).to.equal("STOPPED");
    } finally {
      tradingState.state = saved.state;
      if (saved.flag === undefined) delete process.env.PAPER_ONLY;
      else process.env.PAPER_ONLY = saved.flag;
    }
  });

  it("rejects out-of-range, non-numeric and inverted borrow settings", async () => {
    for (const body of [
      { simulationInputAmount: 1e12 },
      { minBorrowAmount: true },
      { slippageBips: "" },
      { minBorrowAmount: 500, simulationInputAmount: 100 },
    ]) {
      const res = await post("/api/settings", body);
      expect(res.status, JSON.stringify(body)).to.equal(400);
    }
  });

  it("accepts only bounded monitoring fields on the Connext config route", async () => {
    for (const body of [
      { monitoringIntervalMs: 0 },
      { autoForwardEnabled: true },
      { maxRelayerFee: "1" },
    ]) {
      const res = await post("/api/connext/monitoring/config", body);
      expect(res.status, JSON.stringify(body)).to.equal(400);
    }
    const ok = await post("/api/connext/monitoring/config", {
      monitoringIntervalMs: 60000,
      alertOnStuck: true,
    });
    expect(ok.status).to.equal(200);
  });

  it("the open health probe carries no error text, and recorded errors drop URLs", async () => {
    const res = await request(app).get("/healthz");
    expect(res.status).to.equal(200);
    expect(res.body).to.not.have.property("lastErrorMessage");
    expect(
      redactUrls(
        'could not detect network (url="https://eth-mainnet.example/v2/SECRETKEY", code=NETWORK_ERROR)'
      )
    ).to.not.include("SECRETKEY");
  });

  it("serves only allowlisted log files, in the paginated shape", async () => {
    for (const file of [
      ".env",
      "../package.json",
      "server/.settings.json",
      "/etc/passwd",
    ]) {
      expect(
        (await get(`/api/bot-logs?file=${encodeURIComponent(file)}`)).status,
        file
      ).to.equal(400);
    }
    const res = await get("/api/bot-logs?limit=5");
    expect([200, 404]).to.include(res.status);
    if (res.status === 200)
      expect(res.body).to.include.keys("logs", "hasMore", "nextOffset");
  });

  it("answers unknown paths with a JSON 404, not the SPA page", async () => {
    const res = await get("/api/does-not-exist");
    expect(res.status).to.equal(404);
    expect(res.headers["content-type"]).to.match(/json/);
  });
});
