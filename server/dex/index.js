const { V2Adapter } = require("./uniswapV2");
const { SushiV2Adapter } = require("./sushiV2");
const { V3Adapter } = require("./uniswapV3");
const { PancakeV3Adapter } = require("./pancakeV3");
const { CurveAdapter } = require("./curve");
function createAdapters(provider, profile) {
  const adapters = {
    uniswap_v2: new V2Adapter(provider, profile.routers.uniswap_v2),
    sushiswap_v2: new SushiV2Adapter(provider, profile.routers.sushiswap_v2),
    uniswap_v3: new V3Adapter(provider, profile.routers.uniswap_v3),
    pancake_v3: new PancakeV3Adapter(provider, profile.routers.pancake_v3),
  };
  // Curve pools are profile routers of kind "curve", keyed by their dex name.
  for (const [dex, config] of Object.entries(profile.routers))
    if (config.kind === "curve")
      adapters[dex] = new CurveAdapter(provider, config, dex);
  return adapters;
}
module.exports = { createAdapters };
