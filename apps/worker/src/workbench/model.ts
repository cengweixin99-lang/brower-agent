import { readFile } from "node:fs/promises";
import path from "node:path";
import { createWorkbenchModel } from "@pba/agent/provider";
import { priceSchedule } from "@pba/contracts/workbench";
import type { ExecutionModel } from "./activity.ts";

export const DEFAULT_RUN_TOKEN_BUDGET = 2_000_000;
export const DEFAULT_RUN_MAX_REQUESTS = 60;

function parseBudgetInt(raw: string | undefined, min: number, max: number): number | null {
  if (!raw?.trim()) return null;
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

function parseBudgetKeysFromEnvText(content: string): {
  tokenBudget?: string;
  maxRequests?: string;
} {
  const result: { tokenBudget?: string; maxRequests?: string } = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (key !== "PBA_RUN_TOKEN_BUDGET" && key !== "PBA_RUN_MAX_REQUESTS") continue;
    let value = stripped.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    if (key === "PBA_RUN_TOKEN_BUDGET") result.tokenBudget = value;
    else result.maxRequests = value;
  }
  return result;
}

export async function readLiveRunBudget(
  env: Readonly<Record<string, string | undefined>>,
  fallback: { limit: number; maxRequests: number },
): Promise<{ limit: number; maxRequests: number }> {
  let fileTokenBudget: string | undefined;
  let fileMaxRequests: string | undefined;
  const projectRoot = env.PBA_PROJECT_ROOT?.trim();
  if (projectRoot) {
    try {
      const content = await readFile(path.join(projectRoot, ".env"), "utf8");
      const parsed = parseBudgetKeysFromEnvText(content);
      fileTokenBudget = parsed.tokenBudget;
      fileMaxRequests = parsed.maxRequests;
    } catch {
      // Fall back to process.env and startup defaults if the local .env file does not exist yet.
    }
  }
  const limit =
    parseBudgetInt(fileTokenBudget, 10_000, 20_000_000) ??
    parseBudgetInt(env.PBA_RUN_TOKEN_BUDGET, 10_000, 20_000_000) ??
    fallback.limit;
  const maxRequests =
    parseBudgetInt(fileMaxRequests, 1, 500) ??
    parseBudgetInt(env.PBA_RUN_MAX_REQUESTS, 1, 500) ??
    fallback.maxRequests;
  return { limit, maxRequests };
}

export function executionModel(
  env: Readonly<Record<string, string | undefined>>,
): ExecutionModel | undefined {
  if (!env.PBA_EXECUTION_MODE || env.PBA_EXECUTION_MODE === "mock") return undefined;
  if (env.PBA_EXECUTION_MODE !== "pi") throw new Error("invalid_execution_mode");
  // No silent fallback to a simulated success when a real provider is disabled.
  const model = createWorkbenchModel(env);
  const limit = Number(env.PBA_RUN_TOKEN_BUDGET ?? DEFAULT_RUN_TOKEN_BUDGET);
  const maxRequests = Number(env.PBA_RUN_MAX_REQUESTS ?? DEFAULT_RUN_MAX_REQUESTS);
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(maxRequests) || maxRequests <= 0)
    throw new Error("invalid_model_budget");
  return {
    create: () => model,
    pricing: priceSchedule({
      provider: model.model.provider,
      model: model.model.id,
      version: "unpriced-token-budget-v2",
      currency: "TOKENS",
      // Prompt Cache reads cost ~0.1x of uncached input tokens; weight cacheRead at 0.1x.
      rates: { input: 1_000_000, output: 1_000_000, cacheRead: 100_000, cacheWrite: 1_000_000 },
    }),
    limit,
    maxRequests,
  };
}
