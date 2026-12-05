const { z } = require("zod");

// Only monitoring behaviour may change at runtime. Forwarding thresholds,
// auto-forward and relayer-fee caps are deployment configuration.
const monitoringConfigSchema = z
  .object({
    monitoringEnabled: z.boolean(),
    monitoringIntervalMs: z.number().int().min(10_000).max(3_600_000),
    stuckTransferThresholdMs: z.number().int().min(60_000).max(86_400_000),
    alertOnCompletion: z.boolean(),
    alertOnFailure: z.boolean(),
    alertOnStuck: z.boolean(),
  })
  .partial()
  .strict();

// Returns the validated config, or throws an error with statusCode 400.
function parseMonitoringConfig(raw) {
  const parsed = monitoringConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const error = new Error("Invalid monitoring configuration");
  error.statusCode = 400;
  error.details = parsed.error.flatten();
  throw error;
}

module.exports = { monitoringConfigSchema, parseMonitoringConfig };
