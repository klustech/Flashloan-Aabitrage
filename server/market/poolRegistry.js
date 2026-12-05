const { address, integer } = require("../bot/units");
// protocolVersion is 2 or 3 for Uniswap-style pools and 'curve' for one
// pair of coins in a Curve StableSwap pool (see server/dex/curve.js).
function protocolOf(dex) {
  return dex.startsWith("curve") ? "curve" : dex.endsWith("_v3") ? 3 : 2;
}
function canonicalPool(pool, tokens) {
  const token0 = tokens.get(pool.token0),
    token1 = tokens.get(pool.token1);
  const version = protocolOf(pool.dex);
  if (token0.address === token1.address)
    throw new Error("Identical pool tokens");
  const curve =
    version === "curve"
      ? {
          coinIndex0: integer(pool.coinIndex0, "Curve coin index", 0, 7),
          coinIndex1: integer(pool.coinIndex1, "Curve coin index", 0, 7),
        }
      : {};
  if (version === "curve" && curve.coinIndex0 === curve.coinIndex1)
    throw new Error("Identical Curve coin indices");
  return Object.freeze({
    ...pool,
    ...curve,
    chainId: tokens.chainId,
    poolAddress: address(pool.poolAddress || pool.pairAddress),
    token0: token0.address,
    token1: token1.address,
    token0Decimals: token0.decimals,
    token1Decimals: token1.decimals,
    protocolVersion: version,
    feeTier:
      version === 3
        ? integer(pool.feeTier ?? pool.fee, "fee tier", 1, 100000)
        : 0,
    // A Curve view's fee is inside its get_dy quotes and probes.
    feeBps:
      version === 3
        ? Number(pool.feeTier ?? pool.fee) / 100
        : version === "curve"
        ? 0
        : integer(pool.feeBps ?? 30, "fee bps", 0, 9999),
    quoteMethod:
      version === 3
        ? "quoter"
        : version === "curve"
        ? "get_dy"
        : "getAmountsOut",
  });
}
function edge(pool, tokenIn) {
  const input = address(tokenIn);
  if (![pool.token0, pool.token1].includes(input))
    throw new Error("Token outside pool");
  const forward = input === pool.token0;
  const curve =
    pool.protocolVersion === "curve"
      ? {
          curveIndexIn: forward ? pool.coinIndex0 : pool.coinIndex1,
          curveIndexOut: forward ? pool.coinIndex1 : pool.coinIndex0,
          probeIn: forward ? pool.probe01In : pool.probe10In,
          probeOut: forward ? pool.probe01Out : pool.probe10Out,
        }
      : {};
  return {
    ...pool,
    ...curve,
    tokenIn: input,
    tokenOut: forward ? pool.token1 : pool.token0,
    tokenInDecimals: forward ? pool.token0Decimals : pool.token1Decimals,
    tokenOutDecimals: forward ? pool.token1Decimals : pool.token0Decimals,
    tokenA: input,
    tokenB: forward ? pool.token1 : pool.token0,
    reserveIn: forward ? pool.reserve0 : pool.reserve1,
    reserveOut: forward ? pool.reserve1 : pool.reserve0,
  };
}
// One registry entry per pool and token pair: a Curve pool has one per pair.
function poolKey(pool) {
  return `${pool.dex}:${pool.poolAddress}:${pool.token0}:${pool.token1}`;
}
class PoolRegistry {
  constructor(tokens) {
    this.tokens = tokens;
    this.pools = new Map();
  }
  add(pool) {
    const p = canonicalPool(pool, this.tokens);
    this.pools.set(`${p.chainId}:${poolKey(p)}`, p);
    return p;
  }
  values() {
    return [...this.pools.values()];
  }
  edges() {
    return this.values().flatMap((p) => [edge(p, p.token0), edge(p, p.token1)]);
  }
}
module.exports = { PoolRegistry, canonicalPool, edge, poolKey };
