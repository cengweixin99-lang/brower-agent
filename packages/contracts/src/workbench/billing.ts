import type { Entity } from "./index.ts";
import { RuntimeError, record, text, uuid } from "./index.ts";

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface PriceSchedule {
  provider: string;
  model: string;
  version: string;
  currency: "USD" | "CNY" | "TEST" | "TOKENS";
  // TOKENS is an unpriced usage budget: one unit per token, never a monetary cost.
  // Integer micro-currency units per one million tokens. Never provider catalog defaults.
  rates: TokenUsage;
}
export interface ModelReservation {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}
export interface ModelCall extends Entity {
  runId: string;
  epoch: number;
  quote: PriceSchedule;
  inputTokens: number;
  outputTokens: number;
  reservedMicros: number;
  state: "reserved" | "dispatched" | "settled" | "unknown" | "cancelled";
  usage: TokenUsage | null;
  costMicros: number | null;
  reason: string | null;
  reservedAt: string;
  dispatchedAt: string | null;
  finishedAt: string | null;
}
export interface Budget extends Entity {
  runId: string;
  currency: PriceSchedule["currency"];
  limitMicros: number;
  additionalMicros?: number;
  additionalRequests?: number;
}
export interface CostSummary {
  runId: string;
  currency: PriceSchedule["currency"];
  limitMicros: number;
  settledMicros: number;
  reservedMicros: number;
  unknownMicros: number;
  availableMicros: number;
  usage: TokenUsage;
  requests: number;
  unknownRequests: number;
  additionalRequests?: number;
  overrun: boolean;
}
export function nonnegative(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new RuntimeError("invalid_cost_integer", 400);
  return Number(value);
}
export function tokenUsage(value: unknown): TokenUsage {
  const v = record(value);
  return {
    input: nonnegative(v.input),
    output: nonnegative(v.output),
    cacheRead: nonnegative(v.cacheRead),
    cacheWrite: nonnegative(v.cacheWrite),
  };
}
export function priceSchedule(value: unknown): PriceSchedule {
  const v = record(value);
  if (v.currency !== "USD" && v.currency !== "CNY" && v.currency !== "TEST" && v.currency !== "TOKENS")
    throw new RuntimeError("invalid_currency", 400);
  const rates = tokenUsage(v.rates);
  if (
    v.currency === "TOKENS" &&
    (rates.input !== 1_000_000 ||
      rates.output !== 1_000_000 ||
      rates.cacheWrite !== 1_000_000 ||
      (rates.cacheRead !== 1_000_000 && rates.cacheRead !== 100_000))
  )
    throw new RuntimeError("invalid_token_budget_rate", 400);
  return {
    provider: text(v.provider, 200),
    model: text(v.model, 200),
    version: text(v.version, 200),
    currency: v.currency,
    rates,
  };
}
export function validateBilling(table: "budgets" | "modelCalls", value: unknown) {
  const row = record(value);
  uuid(row.runId);
  if (table === "budgets") {
    nonnegative(row.limitMicros);
    if (row.additionalMicros !== undefined) nonnegative(row.additionalMicros);
    if (row.additionalRequests !== undefined) nonnegative(row.additionalRequests);
    if (!["USD", "CNY", "TEST", "TOKENS"].includes(String(row.currency)))
      throw new RuntimeError("invalid_currency", 400);
    return;
  }
  priceSchedule(row.quote);
  for (const key of ["epoch", "inputTokens", "outputTokens", "reservedMicros"]) nonnegative(row[key]);
  if (!["reserved", "dispatched", "settled", "unknown", "cancelled"].includes(String(row.state)))
    throw new RuntimeError("invalid_model_call_state", 400);
  if (row.usage !== null) tokenUsage(row.usage);
  if (row.costMicros !== null) nonnegative(row.costMicros);
  if (row.state === "settled" && (row.usage === null || row.costMicros === null))
    throw new RuntimeError("cost_receipt_required", 400);
  if (row.state !== "settled" && row.costMicros !== null) throw new RuntimeError("unsettled_cost", 400);
  for (const key of ["reservedAt", "dispatchedAt", "finishedAt"])
    if ((key === "reservedAt" || row[key] !== null) && !Number.isFinite(Date.parse(String(row[key]))))
      throw new RuntimeError("invalid_cost_timestamp", 400);
}
