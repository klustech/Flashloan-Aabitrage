const test = require("node:test"),
  assert = require("node:assert/strict");
const crypto = require("crypto"),
  http = require("http");

const ISSUER = "https://tenant.example/",
  AUDIENCE = "https://dashboard.example/api",
  CLAIM = "https://flashloan-arb.com/roles";
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const jwks = {
  keys: [
    {
      ...publicKey.export({ format: "jwk" }),
      kid: "k1",
      use: "sig",
      alg: "RS256",
    },
  ],
};
const b64 = (v) =>
  Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString(
    "base64url"
  );
function sign(claims = {}, header = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: "RS256", typ: "JWT", kid: "k1", ...header });
  const p = b64({
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "auth0|op",
    exp: now + 600,
    iat: now,
    [CLAIM]: ["user"],
    ...claims,
  });
  return `${h}.${p}.${crypto
    .sign("RSA-SHA256", Buffer.from(`${h}.${p}`), privateKey)
    .toString("base64url")}`;
}
const {
  createVerifier,
  createAuthorizer,
  requiredRoles,
  bearerFromWebSocket,
} = require("../../frontend/dashboardAuth");
const verifier = () =>
  createVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: "jwks",
    rolesClaim: CLAIM,
    fetch: async () => jwks,
  });

test("verifier accepts a valid RS256 token and returns its roles", async () => {
  assert.deepEqual(await verifier()(sign({ [CLAIM]: ["admin"] })), {
    subject: "auth0|op",
    roles: ["admin"],
  });
});

test("verifier rejects forged, misdirected and expired tokens", async () => {
  const verify = verifier(),
    now = Math.floor(Date.now() / 1000);
  const good = sign(),
    [h, p] = good.split(".");
  const hs = b64({ alg: "HS256", kid: "k1" });
  const cases = {
    none: `${b64({ alg: "none", kid: "k1" })}.${p}.`,
    hs256: `${hs}.${p}.${crypto
      .createHmac("sha256", JSON.stringify(jwks.keys[0]))
      .update(`${hs}.${p}`)
      .digest("base64url")}`,
    tampered: `${h}.${b64({
      ...JSON.parse(Buffer.from(p, "base64url")),
      [CLAIM]: ["admin"],
    })}.${good.split(".")[2]}`,
    issuer: sign({ iss: "https://evil.example/" }),
    audience: sign({ aud: "https://other.example/api" }),
    expired: sign({ exp: now - 3600 }),
    notYet: sign({ nbf: now + 3600 }),
    unknownKid: sign({}, { kid: "k2" }),
    garbage: "not-a-token",
  };
  for (const [name, token] of Object.entries(cases))
    await assert.rejects(verify(token), undefined, name);
});

test("an unknown kid refetches the JWKS at most once per window", async () => {
  let fetches = 0;
  const verify = createVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: "jwks",
    rolesClaim: CLAIM,
    fetch: async () => {
      fetches++;
      return jwks;
    },
  });
  await verify(sign());
  for (let i = 0; i < 5; i++)
    await assert.rejects(verify(sign({}, { kid: "rotated" })));
  assert.equal(fetches, 1);
});

test("reads need user or admin; state changes need admin except emergency stops", () => {
  assert.deepEqual(requiredRoles("GET", "/api/status"), ["user", "admin"]);
  for (const path of [
    "/api/trading/arm",
    "/api/trading/live",
    "/api/tier1/force-resume-trading",
    "/api/circuit-breaker/reset",
    "/api/settings",
    "/api/trading/pause/x",
  ])
    assert.deepEqual(requiredRoles("POST", path), ["admin"], path);
  for (const path of [
    "/api/trading/pause",
    "/api/stop-bot",
    "/api/tier1/pause-trading",
  ])
    assert.deepEqual(requiredRoles("POST", path), ["user", "admin"], path);
  assert.equal(bearerFromWebSocket("bearer, abc.def.ghi"), "abc.def.ghi");
  assert.equal(bearerFromWebSocket("abc"), null);
});

async function withProxy(auth, fn) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      key: req.headers["x-api-key"],
      authorization: req.headers.authorization,
    });
    res.end("{}");
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const saved = {
    API_KEY: process.env.API_KEY,
    BACKEND_API_URL: process.env.BACKEND_API_URL,
  };
  process.env.API_KEY = "backend-key";
  process.env.BACKEND_API_URL = `http://127.0.0.1:${upstream.address().port}`;
  delete require.cache[require.resolve("../../frontend/server")];
  const { createServer } = require("../../frontend/server");
  const proxy = createServer({ auth });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const call = (method, path, token) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: proxy.address().port,
          method,
          path,
          headers: {
            "x-requested-with": "XMLHttpRequest",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end(method === "GET" ? undefined : "{}");
    });
  try {
    await fn(call, seen);
  } finally {
    proxy.close();
    upstream.close();
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

test("proxy forwards only authorized requests, with the API key and without the user token", async () => {
  const auth = createAuthorizer(
    { AUTH0_DOMAIN: "tenant.example", AUTH0_AUDIENCE: AUDIENCE },
    { verify: verifier() }
  );
  await withProxy(auth, async (call, seen) => {
    assert.equal(await call("GET", "/api/status"), 401);
    assert.equal(await call("GET", "/api/status", "forged.token.value"), 401);
    assert.equal(await call("GET", "/api/status", sign({ [CLAIM]: [] })), 403);
    assert.equal(seen.length, 0);
    const user = sign(),
      admin = sign({ [CLAIM]: ["admin"] });
    assert.equal(await call("GET", "/api/status", user), 200);
    assert.equal(await call("POST", "/api/trading/arm", user), 403);
    assert.equal(
      await call("POST", "/api/tier1/force-resume-trading", user),
      403
    );
    assert.equal(await call("POST", "/api/trading/pause", user), 200);
    assert.equal(await call("POST", "/api/trading/arm", admin), 200);
    assert.deepEqual(
      seen.map((s) => `${s.method} ${s.url}`),
      ["GET /api/status", "POST /api/trading/pause", "POST /api/trading/arm"]
    );
    assert.ok(
      seen.every(
        (s) => s.key === "backend-key" && s.authorization === undefined
      )
    );
  });
});

test("auth0 mode fails closed when unconfigured; private mode is an explicit opt-out", async () => {
  await withProxy(createAuthorizer({}), async (call, seen) => {
    assert.equal(await call("GET", "/api/status", sign()), 503);
    assert.equal(seen.length, 0);
  });
  await withProxy(createAuthorizer({ DASHBOARD_AUTH: "bogus" }), async (call) =>
    assert.equal(await call("GET", "/api/status"), 503)
  );
  await withProxy(
    createAuthorizer({ DASHBOARD_AUTH: "private" }),
    async (call, seen) => {
      assert.equal(await call("POST", "/api/trading/arm"), 200);
      assert.equal(seen.length, 1);
    }
  );
});

test("WebSocket upgrade needs a token in the subprotocol and never forwards it", async () => {
  const WebSocket = require("ws");
  const upstream = http.createServer();
  const seen = [];
  const wss = new WebSocket.Server({
    server: upstream,
    path: "/ws",
    verifyClient: (info) => {
      seen.push(info.req.headers);
      return info.req.headers["x-api-key"] === "backend-key";
    },
  });
  wss.on("connection", (ws) => ws.send("hello"));
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const saved = {
    API_KEY: process.env.API_KEY,
    BACKEND_API_URL: process.env.BACKEND_API_URL,
  };
  process.env.API_KEY = "backend-key";
  process.env.BACKEND_API_URL = `http://127.0.0.1:${upstream.address().port}`;
  delete require.cache[require.resolve("../../frontend/server")];
  const proxy = require("../../frontend/server").createServer({
    auth: createAuthorizer(
      { AUTH0_DOMAIN: "tenant.example", AUTH0_AUDIENCE: AUDIENCE },
      { verify: verifier() }
    ),
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  const url = `ws://127.0.0.1:${proxy.address().port}/ws`;
  const open = (protocols) =>
    new Promise((resolve) => {
      const ws = new WebSocket(url, protocols);
      ws.on("message", (m) => {
        resolve({ ok: true, message: String(m), protocol: ws.protocol });
        ws.close();
      });
      ws.on("unexpected-response", (_req, res) =>
        resolve({ ok: false, status: res.statusCode })
      );
      ws.on("error", () => resolve({ ok: false }));
    });
  try {
    assert.deepEqual(await open(), { ok: false, status: 401 });
    assert.equal((await open(["bearer", "forged.token.value"])).ok, false);
    assert.deepEqual(await open(["bearer", sign()]), {
      ok: true,
      message: "hello",
      protocol: "bearer",
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]["sec-websocket-protocol"], "bearer");
  } finally {
    wss.close();
    proxy.close();
    upstream.close();
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
});
