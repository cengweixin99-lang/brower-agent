import {
  type ModelCall,
  nonnegative,
  type PriceSchedule,
  type TokenUsage,
  tokenUsage,
} from "@pba/contracts/workbench";

export function costMicros(usage: TokenUsage, quote: PriceSchedule): number {
  const u = tokenUsage(usage),
    r = tokenUsage(quote.rates);
  const numerator =
    BigInt(u.input) * BigInt(r.input) +
    BigInt(u.output) * BigInt(r.output) +
    BigInt(u.cacheRead) * BigInt(r.cacheRead) +
    BigInt(u.cacheWrite) * BigInt(r.cacheWrite);
  return nonnegative(Number((numerator + 999999n) / 1000000n));
}
export function effectiveCallState(call: ModelCall, epoch: number, active: boolean): ModelCall["state"] {
  if (call.epoch === epoch && active) return call.state;
  return call.state === "reserved" ? "cancelled" : call.state === "dispatched" ? "unknown" : call.state;
}
