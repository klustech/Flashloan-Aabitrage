const { bn, ceilDiv } = require("../bot/units");
// The base fee of the block after `parent`, by EIP-1559. Bundles target only
// that block, so this is the base fee they pay. Without the parent's gas
// figures, use the most it can be: 12.5% above the parent's.
function nextBaseFee({ baseFeePerGas, gasUsed, gasLimit }) {
  const base = bn(baseFeePerGas);
  if (gasUsed == null || gasLimit == null || bn(gasLimit).lt(2))
    return ceilDiv(base.mul(9), 8);
  const target = bn(gasLimit).div(2),
    used = bn(gasUsed);
  if (used.eq(target)) return base;
  const delta = base.mul(used.sub(target).abs()).div(target).div(8);
  return used.gt(target) ? base.add(delta.gt(0) ? delta : 1) : base.sub(delta);
}
// `parentGasUsed` and `parentGasLimit` are those of the block whose base fee
// is `baseFeePerGas`; the bundle lands in the block after it.
function builderTip({
  profitNativeWei,
  baseFeePerGas,
  parentGasUsed,
  parentGasLimit,
  gasLimit,
  maxBuilderShareBps,
  maxPriorityFeePerGas,
}) {
  const next = nextBaseFee({
    baseFeePerGas,
    gasUsed: parentGasUsed,
    gasLimit: parentGasLimit,
  });
  const budget = bn(profitNativeWei).mul(maxBuilderShareBps).div(10000);
  let priority = budget.div(gasLimit);
  if (priority.gt(maxPriorityFeePerGas)) priority = bn(maxPriorityFeePerGas);
  return {
    baseFeePerGas: next,
    maxPriorityFeePerGas: priority,
    maxFeePerGas: next.add(priority),
    builderPaymentNativeWei: priority.mul(gasLimit),
    builderBudgetNativeWei: budget,
  };
}
module.exports = { builderTip, nextBaseFee };
