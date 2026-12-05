// Dashboard access control for frontend/server.js.
//
// The proxy holds the backend API_KEY, so whoever passes the proxy has full
// backend authority. This module decides who may pass:
//   DASHBOARD_AUTH=auth0    (default) every /api, /metrics and /ws request needs
//                           a valid Auth0 access token (RS256, pinned issuer and
//                           audience). Reads need the "user" or "admin" role;
//                           anything that changes state needs "admin", except
//                           the emergency pause/stop routes, which any operator
//                           may call.
//   DASHBOARD_AUTH=private  no user authentication. Only for a dashboard that is
//                           reachable from the operator's own machine (loopback
//                           port or SSH tunnel); pair it with a
//                           REACT_APP_PRIVATE_DASHBOARD=true build.
// Dependency-free on purpose: the runtime image ships server.js without
// node_modules.
"use strict";
const crypto = require("crypto");
const http = require("http");
const https = require("https");

const CLOCK_LEEWAY_S = 60;
const JWKS_REFETCH_MS = 30000;
const READ_ROLES = ["user", "admin"];
const ADMIN_ROLES = ["admin"];
// Moving toward a stop is always allowed to an operator; resuming is not.
const EMERGENCY_ROUTES = new Set([
  "/api/trading/pause",
  "/api/stop-bot",
  "/api/tier1/pause-trading",
]);

function fetchJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const transport = target.protocol === "https:" ? https : http;
    const req = transport.get(target, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`JWKS HTTP ${res.statusCode}`));
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1e6)
          req.destroy(new Error("JWKS response too large"));
      });
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("JWKS request timed out")));
    req.on("error", reject);
  });
}

function decodePart(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function createVerifier({
  issuer,
  audience,
  jwksUri,
  rolesClaim,
  fetch = fetchJson,
  now = () => Date.now(),
}) {
  if (!issuer || !audience || !jwksUri || !rolesClaim)
    throw new Error("Incomplete token verifier configuration");
  let keys = new Map(),
    fetchedAt = -Infinity,
    inflight = null;
  function refresh() {
    if (!inflight) {
      inflight = Promise.resolve(fetch(jwksUri))
        .then((jwks) => {
          const next = new Map();
          for (const jwk of Array.isArray(jwks?.keys) ? jwks.keys : []) {
            if (
              jwk?.kty !== "RSA" ||
              typeof jwk.kid !== "string" ||
              (jwk.use && jwk.use !== "sig")
            )
              continue;
            try {
              next.set(
                jwk.kid,
                crypto.createPublicKey({ key: jwk, format: "jwk" })
              );
            } catch {
              /* skip malformed key */
            }
          }
          keys = next;
        })
        .finally(() => {
          fetchedAt = now();
          inflight = null;
        });
    }
    return inflight;
  }
  async function keyFor(kid) {
    // An unknown kid may mean the signing key rotated; refetch, but rate-limited
    // so forged kids cannot turn the proxy into a JWKS request amplifier.
    if (!keys.has(kid) && now() - fetchedAt >= JWKS_REFETCH_MS) await refresh();
    return keys.get(kid);
  }
  return async function verify(token) {
    const parts = typeof token === "string" ? token.split(".") : [];
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
      throw new Error("Malformed token");
    const header = decodePart(parts[0]);
    // Pin the algorithm: never let the token choose (no "none", no HS256 with
    // the public key as a secret).
    if (header?.alg !== "RS256" || typeof header.kid !== "string")
      throw new Error("Unsupported token algorithm");
    const key = await keyFor(header.kid);
    if (!key) throw new Error("Unknown signing key");
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    if (
      !crypto.verify(
        "RSA-SHA256",
        signed,
        key,
        Buffer.from(parts[2], "base64url")
      )
    )
      throw new Error("Bad token signature");
    const claims = decodePart(parts[1]);
    const nowS = now() / 1000;
    if (claims?.iss !== issuer) throw new Error("Wrong token issuer");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(audience)) throw new Error("Wrong token audience");
    if (typeof claims.exp !== "number" || nowS > claims.exp + CLOCK_LEEWAY_S)
      throw new Error("Token expired");
    if (
      claims.nbf !== undefined &&
      (typeof claims.nbf !== "number" || nowS + CLOCK_LEEWAY_S < claims.nbf)
    )
      throw new Error("Token not yet valid");
    const roles = Array.isArray(claims[rolesClaim])
      ? claims[rolesClaim].filter((r) => typeof r === "string")
      : [];
    return { subject: claims.sub, roles };
  };
}

function requiredRoles(method, pathname) {
  if (method === "GET" || method === "HEAD") return READ_ROLES;
  if (EMERGENCY_ROUTES.has(pathname)) return READ_ROLES;
  return ADMIN_ROLES;
}

function bearerFromHeader(value) {
  const match = /^Bearer ([^\s]+)$/i.exec(value || "");
  return match ? match[1] : null;
}

// Browsers cannot set headers on a WebSocket, so the client offers the
// subprotocols ["bearer", <token>]; the proxy forwards only "bearer".
function bearerFromWebSocket(value) {
  const offered = String(value || "")
    .split(",")
    .map((s) => s.trim());
  return offered[0] === "bearer" && offered[1] ? offered[1] : null;
}

function createAuthorizer(env = process.env, { verify } = {}) {
  const mode = (env.DASHBOARD_AUTH || "auth0").toLowerCase();
  if (mode === "private")
    return { mode, authorize: async () => ({ ok: true, user: null }) };
  if (mode !== "auth0")
    return {
      mode,
      authorize: async () => ({
        ok: false,
        status: 503,
        error: "Unknown DASHBOARD_AUTH mode",
      }),
    };
  const domain = env.AUTH0_DOMAIN;
  const issuer = env.AUTH0_ISSUER || (domain ? `https://${domain}/` : null);
  const audience = env.AUTH0_AUDIENCE;
  const jwksUri =
    env.AUTH0_JWKS_URI ||
    (domain ? `https://${domain}/.well-known/jwks.json` : null);
  const rolesClaim = env.AUTH0_ROLES_CLAIM || "https://flashloan-arb.com/roles";
  if (!verify && issuer && audience && jwksUri)
    verify = createVerifier({ issuer, audience, jwksUri, rolesClaim });
  return {
    mode,
    async authorize({ method, pathname, token }) {
      if (!verify)
        return {
          ok: false,
          status: 503,
          error: "Dashboard authentication not configured",
        };
      if (!token)
        return { ok: false, status: 401, error: "Authentication required" };
      let user;
      try {
        user = await verify(token);
      } catch {
        return { ok: false, status: 401, error: "Invalid or expired token" };
      }
      const needed = requiredRoles(method, pathname);
      if (!user.roles.some((role) => needed.includes(role)))
        return { ok: false, status: 403, error: "Insufficient role" };
      return { ok: true, user };
    },
  };
}

module.exports = {
  createAuthorizer,
  createVerifier,
  requiredRoles,
  bearerFromHeader,
  bearerFromWebSocket,
  EMERGENCY_ROUTES,
};
