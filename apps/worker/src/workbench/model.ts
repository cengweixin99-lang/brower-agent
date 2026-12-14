import { createWorkbenchModel } from "@pba/agent/provider";
import { priceSchedule } from "@pba/contracts/workbench";
import type { ExecutionModel } from "./activity.ts";

export function executionModel(
  env: Readonly<Record<string, string | undefined>>,
): ExecutionModel | undefined {
  if (!env.PBA_EXECUTION_MODE || env.PBA_EXECUTION_MODE === "mock") return undefined;
  if (env.PBA_EXECUTION_MODE !== "pi") throw new Error("invalid_execution_mode");
  // No silent fallback to a simulated success when a real provider is disabled.
  const model = createWorkbenchModel(env);
  const limit = Number(env.PBA_RUN_TOKEN_BUDGET ?? 100000);
  const maxRequests = Number(env.PBA_RUN_MAX_REQUESTS ?? 20);
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(maxRequests) || maxRequests <= 0)
    throw new Error("invalid_model_budget");
  return {
    create: () => model,
    pricing: priceSchedule({
      provider: model.model.provider,
      model: model.model.id,
      version: "unpriced-token-budget-v1",
      currency: "TOKENS",
      rates: { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 1000000 },
    }),
    limit,
    maxRequests,
  };
}
