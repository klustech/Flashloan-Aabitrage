const { constants } = require("ethers");
const { bn, address } = require("../bot/units");
function swapStep(leg, amountOut, slippageBps, dexType) {
  const minAmountOut = bn(amountOut)
    .mul(10000 - slippageBps)
    .div(10000);
  if (minAmountOut.lte(0)) throw new Error("Zero minimum swap output");
  return {
    dexType,
    router: address(leg.router),
    tokenIn: leg.tokenIn,
    tokenOut: leg.tokenOut,
    minAmountOut,
    v3Fee: leg.feeTier || 0,
    balancerPoolId: leg.poolId || constants.HashZero,
    curveIndexIn: leg.curveIndexIn || 0,
    curveIndexOut: leg.curveIndexOut || 0,
    curveUnderlying: leg.curveUnderlying || false,
    v2Path: leg.protocolVersion === 2 ? [leg.tokenIn, leg.tokenOut] : [],
  };
}
// Pool identity (the router's factory, the factory's pair/pool for the tokens,
// the quoter's factory) cannot change once a pool exists, so it is checked once
// per pool instead of once per block. Concurrent first checks share one request
// and a failed check is not remembered.
function validateOnce(cache, key, check) {
  let pending = cache.get(key);
  if (!pending) {
    if (cache.size > 5000) cache.clear();
    pending = check();
    cache.set(key, pending);
    pending.catch(() => {
      if (cache.get(key) === pending) cache.delete(key);
    });
  }
  return pending;
}
// UniswapV2Library.getAmountOut / getAmountIn, including the router's reverts.
// Fee in basis points: 30 gives the library's 997/1000 exactly, because both
// sides of the division are scaled by the same factor of ten.
function v2AmountOut(amountIn, reserveIn, reserveOut, feeBps) {
  const aIn = bn(amountIn),
    rIn = bn(reserveIn),
    rOut = bn(reserveOut);
  if (aIn.lte(0))
    throw new Error("UniswapV2Library: INSUFFICIENT_INPUT_AMOUNT");
  if (rIn.lte(0) || rOut.lte(0))
    throw new Error("UniswapV2Library: INSUFFICIENT_LIQUIDITY");
  const withFee = aIn.mul(10000 - feeBps);
  return withFee.mul(rOut).div(rIn.mul(10000).add(withFee));
}
function v2AmountIn(amountOut, reserveIn, reserveOut, feeBps) {
  const aOut = bn(amountOut),
    rIn = bn(reserveIn),
    rOut = bn(reserveOut);
  if (aOut.lte(0))
    throw new Error("UniswapV2Library: INSUFFICIENT_OUTPUT_AMOUNT");
  if (rIn.lte(0) || rOut.lte(0))
    throw new Error("UniswapV2Library: INSUFFICIENT_LIQUIDITY");
  if (aOut.gte(rOut))
    throw new Error("UniswapV2Library: INSUFFICIENT_LIQUIDITY");
  return rIn
    .mul(aOut)
    .mul(10000)
    .div(rOut.sub(aOut).mul(10000 - feeBps))
    .add(1);
}
module.exports = { swapStep, validateOnce, v2AmountOut, v2AmountIn };
