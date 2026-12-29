import { setTimeout as delay } from "node:timers/promises";
import { emit, errorFields, newContext, validId } from "@pba/diagnostics";
import type { Runtime } from "@pba/runtime";
import type { ExecutionResult } from "./activity.ts";

export interface TraceCarrier {
  traceId: string;
  spanId: string;
}

export type LocalRunExecutor = (
  runId: string,
  trace: TraceCarrier | undefined,
  signal: AbortSignal,
  attempt: number,
) => Promise<ExecutionResult>;

export interface LocalOrchestratorOptions {
  runtime: Pick<Runtime, "pending" | "delivered">;
  runtimes?: () => Promise<readonly Pick<Runtime, "pending" | "delivered">[]>;
  executeRun: LocalRunExecutor;
  pollIntervalMs?: number;
  queuedDelayMs?: number;
  errorBackoffsMs?: readonly number[];
  maxConsecutiveErrors?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 200;
const DEFAULT_QUEUED_DELAY_MS = 500;
const DEFAULT_ERROR_BACKOFFS_MS: readonly number[] = [1000, 2000, 5000, 10000];
const DEFAULT_MAX_CONSECUTIVE_ERRORS = 5;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (signal.aborted || isAbortError(error)) return;
    throw error;
  }
}

function clampRetryMs(value: number): number {
  const finite = Number.isFinite(value) ? Math.round(value) : 1;
  return Math.max(1, Math.min(60000, finite));
}

export class LocalOrchestrator {
  private readonly runtime: Pick<Runtime, "pending" | "delivered">;
  private readonly runtimes: (() => Promise<readonly Pick<Runtime, "pending" | "delivered">[]>) | undefined;
  private readonly executeRun: LocalRunExecutor;
  private readonly pollIntervalMs: number;
  private readonly queuedDelayMs: number;
  private readonly errorBackoffsMs: readonly number[];
  private readonly maxConsecutiveErrors: number;
  private readonly active = new Map<string, Promise<void>>();
  private controller = new AbortController();
  private timer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight: Promise<void> | null = null;
  private started = false;

  constructor(options: LocalOrchestratorOptions) {
    this.runtime = options.runtime;
    this.runtimes = options.runtimes;
    this.executeRun = options.executeRun;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.queuedDelayMs = options.queuedDelayMs ?? DEFAULT_QUEUED_DELAY_MS;
    this.errorBackoffsMs = options.errorBackoffsMs ?? DEFAULT_ERROR_BACKOFFS_MS;
    this.maxConsecutiveErrors = options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_ERRORS;
  }

  get activeCount(): number {
    return this.active.size;
  }

  get running(): boolean {
    return this.started;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.controller = new AbortController();
    void this.poll();
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollIntervalMs);
  }

  async stop(): Promise<void> {
    if (!this.started && this.active.size === 0 && !this.pollInFlight) return;
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.controller.abort();
    if (this.pollInFlight) await Promise.allSettled([this.pollInFlight]);
    if (this.active.size > 0) await Promise.allSettled([...this.active.values()]);
  }

  async poll(): Promise<void> {
    if (!this.started || this.controller.signal.aborted || this.pollInFlight) return;
    const current = (async () => {
      try {
        const targets = this.runtimes ? await this.runtimes() : [this.runtime];
        for (const target of targets) {
          if (this.controller.signal.aborted) break;
          const items = await target.pending();
          for (const item of items) {
            if (this.controller.signal.aborted) break;
            const trace =
              item.trace && validId(item.trace.traceId) && validId(item.trace.spanId)
                ? { traceId: item.trace.traceId, spanId: item.trace.spanId }
                : undefined;
            await target.delivered(item.id);
            this.launchRun(item.runId, trace);
          }
        }
      } catch (error) {
        if (!this.controller.signal.aborted && !isAbortError(error)) {
          emit("worker", "local.orchestrator.poll", "error", errorFields(error), newContext());
        }
      }
    })();
    this.pollInFlight = current;
    try {
      await current;
    } finally {
      if (this.pollInFlight === current) this.pollInFlight = null;
    }
  }

  private launchRun(runId: string, trace: TraceCarrier | undefined): void {
    if (this.controller.signal.aborted || this.active.has(runId)) return;
    const signal = this.controller.signal;
    const task = this.runLoop(runId, trace, signal).finally(() => {
      if (this.active.get(runId) === task) this.active.delete(runId);
    });
    this.active.set(runId, task);
  }

  private async runLoop(runId: string, trace: TraceCarrier | undefined, signal: AbortSignal): Promise<void> {
    let consecutiveErrors = 0;
    let attempt = 1;
    while (!signal.aborted) {
      try {
        const result = await this.executeRun(runId, trace, signal, attempt);
        consecutiveErrors = 0;
        attempt = 1;
        if (result === "end") return;
        const waitMs = typeof result === "object" ? clampRetryMs(result.retryAfterMs) : this.queuedDelayMs;
        await sleepAbortable(waitMs, signal);
      } catch (error) {
        if (signal.aborted || isAbortError(error)) return;
        consecutiveErrors++;
        attempt++;
        const parent = trace && validId(trace.traceId) && validId(trace.spanId) ? trace : undefined;
        if (consecutiveErrors >= this.maxConsecutiveErrors) {
          emit(
            "worker",
            "local.orchestrator.run_failed",
            "error",
            {
              ...errorFields(error),
              attributes: { count: consecutiveErrors, outcome: "failed" },
            },
            newContext({ ...parent, runId, attempt }),
          );
          return;
        }
        const index = Math.min(consecutiveErrors - 1, this.errorBackoffsMs.length - 1);
        const backoffMs = this.errorBackoffsMs[index] ?? 10000;
        emit(
          "worker",
          "local.orchestrator.run_retry",
          "error",
          {
            ...errorFields(error),
            attributes: { count: consecutiveErrors, waitMs: backoffMs, retry: true },
          },
          newContext({ ...parent, runId, attempt }),
        );
        await sleepAbortable(backoffMs, signal);
      }
    }
  }
}

export function runLocalOrchestrator(options: LocalOrchestratorOptions): LocalOrchestrator {
  const orchestrator = new LocalOrchestrator(options);
  orchestrator.start();
  return orchestrator;
}
