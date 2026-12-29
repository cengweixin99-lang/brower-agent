import {
  BudgetAdmissionError,
  type CommandMeta,
  type CostSummary,
  type ModelReservation,
  nonnegative,
  type PriceSchedule,
  priceSchedule,
  RuntimeError,
  type TokenUsage,
  tokenUsage,
  uuid,
} from "@pba/contracts/workbench";
import { costMicros, effectiveCallState } from "../domain/cost.ts";
import { assertExecution } from "../domain/state.ts";
import type { Transaction } from "../ports/store.ts";
import { required } from "./records.ts";
import type { Runtime } from "./runtime.ts";

export class Billing {
  readonly runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }
  async summary(tx: Transaction, runId: string): Promise<CostSummary | null> {
    const budget = await tx.get("budgets", runId);
    if (!budget) return null;
    const run = await tx.get("runs", runId);
    if (!run) throw new RuntimeError("run_not_found");
    const summary: CostSummary = {
      runId,
      currency: budget.currency,
      limitMicros: nonnegative(budget.limitMicros + (budget.additionalMicros ?? 0)),
      settledMicros: 0,
      reservedMicros: 0,
      unknownMicros: 0,
      availableMicros: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      requests: 0,
      unknownRequests: 0,
      additionalRequests: budget.additionalRequests ?? 0,
      overrun: false,
    };
    for (const call of (await tx.list("modelCalls")).filter((c) => c.runId === runId)) {
      const state = effectiveCallState(call, run.epoch, run.status === "running");
      if (state !== "cancelled") summary.requests++;
      if (state === "settled") {
        summary.settledMicros = nonnegative(summary.settledMicros + (call.costMicros ?? 0));
        if (call.usage)
          for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const)
            summary.usage[key] = nonnegative(summary.usage[key] + call.usage[key]);
      } else if (state === "unknown") {
        summary.unknownMicros = nonnegative(summary.unknownMicros + call.reservedMicros);
        summary.unknownRequests++;
      } else if (state === "reserved" || state === "dispatched")
        summary.reservedMicros = nonnegative(summary.reservedMicros + call.reservedMicros);
    }
    const held = nonnegative(summary.settledMicros + summary.unknownMicros + summary.reservedMicros);
    summary.availableMicros = Math.max(0, summary.limitMicros - held);
    summary.overrun = held > summary.limitMicros;
    return summary;
  }
  remainingRequests(runId: string, epoch: number, maxRequests = Number.MAX_SAFE_INTEGER) {
    nonnegative(maxRequests);
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const budget = await required(tx, "budgets", runId);
      const summary = await this.summary(tx, runId);
      if (!summary) throw new RuntimeError("budget_not_found");
      return Math.max(
        0,
        Math.min(Number.MAX_SAFE_INTEGER, maxRequests + (budget.additionalRequests ?? 0)) - summary.requests,
      );
    });
  }
  inputAllowance(runId: string, epoch: number, pricing: PriceSchedule, outputTokens: number) {
    const quote = priceSchedule(pricing);
    nonnegative(outputTokens);
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const summary = await this.summary(tx, runId);
      if (!summary || summary.currency !== quote.currency) throw new RuntimeError("budget_policy_changed");
      const available =
        BigInt(summary.availableMicros) * 1000000n - BigInt(outputTokens) * BigInt(quote.rates.output);
      if (available < 0n) return 0;
      const rate = BigInt(Math.max(quote.rates.input, quote.rates.cacheRead, quote.rates.cacheWrite));
      const allowance = rate ? available / rate : BigInt(Number.MAX_SAFE_INTEGER);
      return Number(
        allowance > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : allowance,
      );
    });
  }
  configure(runId: string, epoch: number, currency: PriceSchedule["currency"], limitMicros: number) {
    nonnegative(limitMicros);
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const budget = await tx.get("budgets", runId);
      if (budget && (budget.currency !== currency || budget.limitMicros !== limitMicros))
        throw new RuntimeError("budget_policy_changed");
      if (!budget) await tx.put("budgets", { ...this.runtime.entity(runId), runId, currency, limitMicros });
    });
  }
  extend(runId: string, meta: CommandMeta, additionalMicros: number, additionalRequests: number) {
    nonnegative(additionalMicros);
    nonnegative(additionalRequests);
    if (!additionalMicros && !additionalRequests) throw new RuntimeError("empty_budget_extension", 400);
    return this.runtime.tx((tx) =>
      this.runtime.command(
        tx,
        meta,
        JSON.stringify(["extend_budget", runId, additionalMicros, additionalRequests]),
        async () => {
          const e = await this.runtime.execution(tx, runId);
          const c = await required(tx, "conversations", e.run.conversationId);
          if (c.version !== meta.expectedVersion) throw new RuntimeError("version_conflict");
          if (e.run.status !== "suspended" || !["human", "idle"].includes(e.lease.state))
            throw new RuntimeError("budget_extension_requires_pause");
          const budget = await required(tx, "budgets", runId);
          budget.additionalMicros = nonnegative((budget.additionalMicros ?? 0) + additionalMicros);
          budget.additionalRequests = nonnegative((budget.additionalRequests ?? 0) + additionalRequests);
          nonnegative(budget.limitMicros + budget.additionalMicros);
          await tx.put("budgets", budget);
          await this.runtime.event(tx, c, "budget_extended");
          return runId; // No implicit resume and no resetting receipts or pending actions.
        },
      ),
    );
  }
  reserve(
    id: string,
    runId: string,
    epoch: number,
    request: ModelReservation,
    pricing: PriceSchedule,
    limitMicros: number,
    maxRequests = Number.MAX_SAFE_INTEGER,
  ) {
    uuid(id);
    nonnegative(maxRequests);
    const quote = priceSchedule(pricing);
    nonnegative(limitMicros);
    nonnegative(request.inputTokens);
    nonnegative(request.outputTokens);
    if (request.provider !== quote.provider || request.model !== quote.model)
      throw new RuntimeError("model_price_mismatch");
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const prior = await tx.get("modelCalls", id);
      if (prior) {
        if (
          prior.runId !== runId ||
          prior.epoch !== epoch ||
          JSON.stringify(priceSchedule(prior.quote)) !== JSON.stringify(quote) ||
          prior.inputTokens !== request.inputTokens ||
          prior.outputTokens !== request.outputTokens
        )
          throw new RuntimeError("reservation_conflict");
        return id;
      }
      const budget = await tx.get("budgets", runId);
      if (budget && (budget.currency !== quote.currency || budget.limitMicros !== limitMicros))
        throw new RuntimeError("budget_policy_changed");
      if (!budget)
        await tx.put("budgets", {
          ...this.runtime.entity(runId),
          runId,
          currency: quote.currency,
          limitMicros,
        });
      // Unsent reservations can be cancelled after fencing. Dispatched calls
      // may have been billed even if the worker never received their response.
      for (const call of (await tx.list("modelCalls")).filter((c) => c.runId === runId)) {
        const state = effectiveCallState(call, epoch, true);
        if (state !== call.state) {
          call.state = state;
          call.reason = "executor_replaced";
          call.finishedAt = new Date().toISOString();
          await tx.put("modelCalls", call);
        }
      }
      const inputRate = Math.max(quote.rates.input, quote.rates.cacheRead, quote.rates.cacheWrite);
      const reservedMicros = costMicros(
        { input: request.inputTokens, output: request.outputTokens, cacheRead: 0, cacheWrite: 0 },
        { ...quote, rates: { ...quote.rates, input: inputRate } },
      );
      const summary = await this.summary(tx, runId);
      if (!summary) throw new RuntimeError("budget_not_found");
      const remainingRequests = Math.max(
        0,
        Math.min(Number.MAX_SAFE_INTEGER, maxRequests + (budget?.additionalRequests ?? 0)) - summary.requests,
      );
      const requestLimitReached = remainingRequests === 0;
      const reservationExceedsAvailable = reservedMicros > summary.availableMicros;
      if (summary.overrun || requestLimitReached || reservationExceedsAvailable)
        throw new BudgetAdmissionError({
          reason: summary.overrun
            ? "budget_overrun"
            : requestLimitReached
              ? "request_limit"
              : quote.currency === "TOKENS"
                ? "token_limit"
                : "cost_limit",
          currency: quote.currency,
          estimatedInputTokens: request.inputTokens,
          estimatedOutputTokens: request.outputTokens,
          requiredMicros: reservedMicros,
          limitMicros: summary.limitMicros,
          availableMicros: summary.availableMicros,
          settledMicros: summary.settledMicros,
          reservedMicros: summary.reservedMicros,
          unknownMicros: summary.unknownMicros,
          requests: summary.requests,
          remainingRequests,
          unknownRequests: summary.unknownRequests,
          requestLimitReached,
          reservationExceedsAvailable,
          overrun: summary.overrun,
        });
      await tx.put("modelCalls", {
        ...this.runtime.entity(id),
        runId,
        epoch,
        quote,
        inputTokens: request.inputTokens,
        outputTokens: request.outputTokens,
        reservedMicros,
        state: "reserved",
        usage: null,
        costMicros: null,
        reason: null,
        reservedAt: new Date().toISOString(),
        dispatchedAt: null,
        finishedAt: null,
      });
      return id;
    });
  }
  dispatch(id: string, runId: string, epoch: number) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const call = await tx.get("modelCalls", id);
      if (!call || call.runId !== runId || call.epoch !== epoch || call.state !== "reserved")
        throw new RuntimeError("model_call_not_dispatchable");
      call.state = "dispatched";
      call.dispatchedAt = new Date().toISOString();
      await tx.put("modelCalls", call);
    });
  }
  settle(id: string, runId: string, usage: TokenUsage | null, reason: string | null) {
    return this.runtime.tx(async (tx) => {
      const call = await tx.get("modelCalls", id);
      if (!call || call.runId !== runId || call.state === "reserved" || call.state === "cancelled")
        throw new RuntimeError("model_call_not_dispatched");
      const measured = usage ? tokenUsage(usage) : null;
      if (call.state === "settled") {
        if (measured && JSON.stringify(measured) !== JSON.stringify(tokenUsage(call.usage)))
          throw new RuntimeError("model_receipt_conflict");
        return; // Duplicate or late unknown callbacks cannot charge twice or downgrade evidence.
      }
      call.usage = measured;
      call.costMicros = measured ? costMicros(measured, call.quote) : null;
      call.state = measured ? "settled" : "unknown";
      call.reason = reason;
      call.finishedAt = new Date().toISOString();
      await tx.put("modelCalls", call);
    });
  }
  cancel(id: string, runId: string) {
    return this.runtime.tx(async (tx) => {
      const call = await tx.get("modelCalls", id);
      if (!call || call.runId !== runId) throw new RuntimeError("model_call_not_found");
      if (call.state !== "reserved") return;
      call.state = "cancelled";
      call.finishedAt = new Date().toISOString();
      call.reason = "cancelled_before_dispatch";
      await tx.put("modelCalls", call);
    });
  }
}
