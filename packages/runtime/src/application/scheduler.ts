import type { Runtime } from "./runtime.ts";
import {
  DEFAULT_MISSED_RUN_GRACE_MS,
  type ProcessDueResult,
  type ScheduledTaskTriggerOutcome,
} from "./scheduled-tasks.ts";

export interface TaskSchedulerOptions {
  listWorkspaces: () => Promise<readonly { id: string }[]>;
  runtimeFor: (workspaceId: string) => Runtime;
  now?: () => number;
  tickIntervalMs?: number;
  missedRunGraceMs?: number;
  onTriggered?: (event: ScheduledTaskTriggerOutcome) => void;
  onError?: (error: unknown) => void;
}

const DEFAULT_TICK_INTERVAL_MS = 5000;

export class TaskScheduler {
  private readonly listWorkspaces: () => Promise<readonly { id: string }[]>;
  private readonly runtimeFor: (workspaceId: string) => Runtime;
  private readonly now: () => number;
  private readonly tickIntervalMs: number;
  private readonly missedRunGraceMs: number;
  private readonly onTriggered: ((event: ScheduledTaskTriggerOutcome) => void) | undefined;
  private readonly onError: ((error: unknown) => void) | undefined;
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickInFlight: Promise<ProcessDueResult> | null = null;
  private started = false;

  constructor(options: TaskSchedulerOptions) {
    this.listWorkspaces = options.listWorkspaces;
    this.runtimeFor = options.runtimeFor;
    this.now = options.now ?? Date.now;
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.missedRunGraceMs = options.missedRunGraceMs ?? DEFAULT_MISSED_RUN_GRACE_MS;
    this.onTriggered = options.onTriggered;
    this.onError = options.onError;
  }

  get running(): boolean {
    return this.started;
  }

  currentTimeMs(): number {
    return this.now();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.tickInFlight) {
      await Promise.allSettled([this.tickInFlight]);
    }
  }

  async tick(): Promise<ProcessDueResult> {
    if (this.tickInFlight) return this.tickInFlight;
    const current = (async (): Promise<ProcessDueResult> => {
      const summary: ProcessDueResult = {
        triggered: [],
        skipped: [],
        failed: [],
        reconciled: 0,
      };
      try {
        const workspaces = await this.listWorkspaces();
        const nowMs = this.now();
        for (const ws of workspaces) {
          const wsRuntime = this.runtimeFor(ws.id);
          const partial = await wsRuntime.schedules.processDue(nowMs, this.missedRunGraceMs);
          summary.reconciled += partial.reconciled;
          for (const item of partial.triggered) {
            summary.triggered.push(item);
            this.onTriggered?.(item);
          }
          for (const item of partial.skipped) summary.skipped.push(item);
          for (const item of partial.failed) summary.failed.push(item);
        }
      } catch (error) {
        this.onError?.(error);
      }
      return summary;
    })();
    this.tickInFlight = current;
    try {
      return await current;
    } finally {
      if (this.tickInFlight === current) this.tickInFlight = null;
    }
  }
}
