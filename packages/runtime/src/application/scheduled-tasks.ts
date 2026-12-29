import {
  type Conversation,
  type CreateScheduledTaskInput,
  MAX_SCHEDULED_TASK_RECENT_RUNS,
  parseTaskSchedule,
  type Run,
  RuntimeError,
  type ScheduledTask,
  type ScheduledTaskRunRecord,
  type ScheduledTaskRunStatus,
  type ScheduledTaskSessionMode,
  type UpdateScheduledTaskInput,
  uuid,
  validateTimezone,
  text as validText,
} from "@pba/contracts/workbench";
import { computeNextRunAt, defaultTimezone, getZonedParts } from "../domain/schedule.ts";
import { terminal } from "../domain/state.ts";
import type { Transaction } from "../ports/store.ts";
import type { Runtime } from "./runtime.ts";

export const DEFAULT_MISSED_RUN_GRACE_MS = 15 * 60 * 1000;

export interface ScheduledTaskTriggerOutcome {
  workspaceId: string;
  taskId: string;
  runId: string;
  conversationId: string;
}

export interface ProcessDueResult {
  triggered: ScheduledTaskTriggerOutcome[];
  skipped: Array<{ workspaceId: string; taskId: string; reason: string }>;
  failed: Array<{ workspaceId: string; taskId: string; reason: string }>;
  reconciled: number;
}

function mapRunStatus(status: Run["status"]): Exclude<ScheduledTaskRunStatus, "idle" | "skipped"> {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "stopped") return "stopped";
  if (status === "suspended") return "suspended";
  return "running";
}

function formatScheduledConversationTitle(name: string, nowMs: number, timeZone: string): string {
  const p = getZonedParts(nowMs, timeZone);
  const stamp = `${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  const full = `[定时] ${name} ${stamp}`;
  return full.length > 200 ? full.slice(0, 200) : full;
}

function pushRunRecord(
  existing: readonly ScheduledTaskRunRecord[],
  record: ScheduledTaskRunRecord,
): ScheduledTaskRunRecord[] {
  return [record, ...existing].slice(0, MAX_SCHEDULED_TASK_RECENT_RUNS);
}

function parseSessionMode(
  rawMode: unknown,
  rawConversationId: unknown,
): { sessionMode: ScheduledTaskSessionMode; conversationId: string | null } {
  const hasConv = typeof rawConversationId === "string" && rawConversationId.trim().length > 0;
  let sessionMode: ScheduledTaskSessionMode;
  if (rawMode === undefined) {
    sessionMode = hasConv ? "reuse" : "new";
  } else if (rawMode === "new" || rawMode === "reuse") {
    sessionMode = rawMode;
  } else {
    throw new RuntimeError("invalid_scheduled_task_session_mode", 400);
  }
  if (sessionMode === "new") {
    return { sessionMode: "new", conversationId: null };
  }
  if (!hasConv) {
    throw new RuntimeError("scheduled_task_conversation_required", 400);
  }
  return { sessionMode: "reuse", conversationId: uuid(rawConversationId) };
}

export class ScheduledTasks {
  readonly runtime: Runtime;

  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  private async reconcileTaskInTx(
    tx: Transaction,
    task: ScheduledTask,
    nowIso: string,
  ): Promise<{ task: ScheduledTask; changed: boolean }> {
    let changed = false;
    const nextRuns: ScheduledTaskRunRecord[] = [];
    for (const entry of task.recentRuns) {
      if (entry.status === "running" && entry.runId) {
        const run = await tx.get("runs", entry.runId);
        if (run) {
          const mapped = mapRunStatus(run.status);
          if (mapped !== "running") {
            const error = run.error ?? (mapped === "suspended" ? (run.reason ?? "suspended") : null);
            nextRuns.push({
              ...entry,
              status: mapped,
              finishedAt: entry.finishedAt ?? nowIso,
              summary: run.summary ? run.summary.slice(0, 4000) : entry.summary,
              error: error ? error.slice(0, 2000) : null,
            });
            changed = true;
            continue;
          }
        }
      }
      nextRuns.push(entry);
    }

    let lastStatus = task.lastStatus;
    let lastError = task.lastError;
    if (task.lastStatus === "running" && task.lastRunId) {
      const run = await tx.get("runs", task.lastRunId);
      if (run) {
        const mapped = mapRunStatus(run.status);
        if (mapped !== "running") {
          lastStatus = mapped;
          const error = run.error ?? (mapped === "suspended" ? (run.reason ?? "suspended") : null);
          lastError = error ? error.slice(0, 2000) : null;
          changed = true;
        }
      }
    }

    if (!changed) return { task, changed: false };
    return {
      task: {
        ...task,
        lastStatus,
        lastError,
        recentRuns: nextRuns,
        updatedAt: nowIso,
      },
      changed: true,
    };
  }

  private async ensureProfileInTx(tx: Transaction): Promise<string> {
    const profiles = await tx.list("profiles");
    const first = profiles[0];
    if (first) return first.id;
    const created = { ...this.runtime.entity(), name: "默认身份" };
    await tx.put("profiles", created);
    return created.id;
  }

  private async resolveTargetConversationInTx(
    tx: Transaction,
    task: ScheduledTask,
    nowMs: number,
  ): Promise<
    | { ok: true; conversation: Conversation }
    | { ok: false; code: "target_session_unavailable" | "target_session_busy" }
  > {
    if (task.sessionMode === "reuse") {
      if (!task.conversationId) {
        return { ok: false, code: "target_session_unavailable" };
      }
      const conversation = await tx.get("conversations", task.conversationId);
      if (!conversation || conversation.archived) {
        return { ok: false, code: "target_session_unavailable" };
      }
      const busy = (await tx.list("runs")).some(
        (r) => r.conversationId === conversation.id && !terminal(r.status),
      );
      if (busy) {
        return { ok: false, code: "target_session_busy" };
      }
      return { ok: true, conversation };
    }
    const profileId = await this.ensureProfileInTx(tx);
    const title = formatScheduledConversationTitle(task.name, nowMs, task.timezone);
    const conversation = await this.runtime.createConversationInTx(tx, profileId, title);
    return { ok: true, conversation };
  }

  private async hasActiveRunInTx(tx: Transaction, task: ScheduledTask): Promise<boolean> {
    if (!task.lastRunId) return false;
    const run = await tx.get("runs", task.lastRunId);
    return Boolean(run && !terminal(run.status));
  }

  list(nowMs = Date.now()): Promise<ScheduledTask[]> {
    const nowIso = new Date(nowMs).toISOString();
    return this.runtime.tx(async (tx) => {
      const items = await tx.list("scheduledTasks");
      const hydrated: ScheduledTask[] = [];
      for (const item of items) {
        const { task } = await this.reconcileTaskInTx(tx, item, nowIso);
        hydrated.push(task);
      }
      return hydrated.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    });
  }

  get(id: string, nowMs = Date.now()): Promise<ScheduledTask | null> {
    const taskId = uuid(id);
    const nowIso = new Date(nowMs).toISOString();
    return this.runtime.tx(async (tx) => {
      const item = await tx.get("scheduledTasks", taskId);
      if (!item) return null;
      const { task } = await this.reconcileTaskInTx(tx, item, nowIso);
      return task;
    });
  }

  runs(id: string, nowMs = Date.now()): Promise<ScheduledTaskRunRecord[]> {
    const taskId = uuid(id);
    const nowIso = new Date(nowMs).toISOString();
    return this.runtime.tx(async (tx) => {
      const item = await tx.get("scheduledTasks", taskId);
      if (!item) throw new RuntimeError("scheduled_task_not_found", 404);
      const { task } = await this.reconcileTaskInTx(tx, item, nowIso);
      return task.recentRuns;
    });
  }

  create(input: CreateScheduledTaskInput, nowMs = Date.now()): Promise<ScheduledTask> {
    const name = validText(input.name, 120).trim();
    const prompt = validText(input.prompt, 8000).trim();
    const schedule = parseTaskSchedule(input.schedule);
    const timezone = input.timezone !== undefined ? validateTimezone(input.timezone) : defaultTimezone();
    const enabled = input.enabled !== false;
    const { sessionMode, conversationId } = parseSessionMode(input.sessionMode, input.conversationId);
    const nextRunAt = enabled ? computeNextRunAt(schedule, timezone, nowMs) : null;
    if (enabled && nextRunAt === null) {
      throw new RuntimeError("schedule_in_past", 400);
    }
    const nowIso = new Date(nowMs).toISOString();

    return this.runtime.tx(async (tx) => {
      if (sessionMode === "reuse" && conversationId) {
        const conversation = await tx.get("conversations", conversationId);
        if (!conversation) throw new RuntimeError("conversation_not_found", 404);
        if (conversation.archived) throw new RuntimeError("conversation_archived", 409);
      }
      const task: ScheduledTask = {
        ...this.runtime.entity(),
        name,
        prompt,
        sessionMode,
        conversationId,
        schedule,
        timezone,
        enabled,
        nextRunAt,
        lastRunAt: null,
        lastRunId: null,
        lastConversationId: null,
        lastStatus: "idle",
        lastError: null,
        recentRuns: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await tx.put("scheduledTasks", task);
      return task;
    });
  }

  update(id: string, input: UpdateScheduledTaskInput, nowMs = Date.now()): Promise<ScheduledTask> {
    const taskId = uuid(id);
    const nowIso = new Date(nowMs).toISOString();

    return this.runtime.tx(async (tx) => {
      const existing = await tx.get("scheduledTasks", taskId);
      if (!existing) throw new RuntimeError("scheduled_task_not_found", 404);
      const { task: current } = await this.reconcileTaskInTx(tx, existing, nowIso);

      const name = input.name !== undefined ? validText(input.name, 120).trim() : current.name;
      const prompt = input.prompt !== undefined ? validText(input.prompt, 8000).trim() : current.prompt;
      const schedule = input.schedule !== undefined ? parseTaskSchedule(input.schedule) : current.schedule;
      const timezone = input.timezone !== undefined ? validateTimezone(input.timezone) : current.timezone;
      const enabled = input.enabled !== undefined ? Boolean(input.enabled) : current.enabled;

      const modeChanged = input.sessionMode !== undefined || input.conversationId !== undefined;
      const { sessionMode, conversationId } = modeChanged
        ? parseSessionMode(
            input.sessionMode ?? current.sessionMode,
            input.conversationId !== undefined ? input.conversationId : current.conversationId,
          )
        : { sessionMode: current.sessionMode, conversationId: current.conversationId };

      if (sessionMode === "reuse" && conversationId) {
        const conversation = await tx.get("conversations", conversationId);
        if (!conversation) throw new RuntimeError("conversation_not_found", 404);
        if (conversation.archived) throw new RuntimeError("conversation_archived", 409);
      }

      const scheduleChanged =
        input.schedule !== undefined ||
        input.timezone !== undefined ||
        (input.enabled !== undefined && enabled !== current.enabled);

      let nextRunAt = current.nextRunAt;
      if (!enabled) {
        nextRunAt = null;
      } else if (scheduleChanged || nextRunAt === null) {
        nextRunAt = computeNextRunAt(schedule, timezone, nowMs);
        if (nextRunAt === null) {
          throw new RuntimeError("schedule_in_past", 400);
        }
      }

      const updated: ScheduledTask = {
        ...current,
        name,
        prompt,
        sessionMode,
        conversationId,
        schedule,
        timezone,
        enabled,
        nextRunAt,
        updatedAt: nowIso,
      };
      await tx.put("scheduledTasks", updated);
      return updated;
    });
  }

  remove(id: string): Promise<boolean> {
    const taskId = uuid(id);
    return this.runtime.tx((tx) => tx.delete("scheduledTasks", taskId));
  }

  removeAll(): Promise<number> {
    return this.runtime.tx(async (tx) => {
      const items = await tx.list("scheduledTasks");
      let deleted = 0;
      for (const item of items) {
        if (await tx.delete("scheduledTasks", item.id)) deleted++;
      }
      return deleted;
    });
  }

  triggerNow(
    id: string,
    nowMs = Date.now(),
  ): Promise<{ task: ScheduledTask; runId: string; conversationId: string }> {
    const taskId = uuid(id);
    const nowIso = new Date(nowMs).toISOString();

    return this.runtime.tx(async (tx) => {
      const existing = await tx.get("scheduledTasks", taskId);
      if (!existing) throw new RuntimeError("scheduled_task_not_found", 404);
      const { task } = await this.reconcileTaskInTx(tx, existing, nowIso);

      if (await this.hasActiveRunInTx(tx, task)) {
        throw new RuntimeError("scheduled_task_already_running", 409);
      }

      const target = await this.resolveTargetConversationInTx(tx, task, nowMs);
      if (!target.ok) {
        throw new RuntimeError(target.code, 409);
      }

      const runId = await this.runtime.enqueueFreshRunInTx(tx, target.conversation, task.prompt);
      const updated: ScheduledTask = {
        ...task,
        lastRunAt: nowIso,
        lastRunId: runId,
        lastConversationId: target.conversation.id,
        lastStatus: "running",
        lastError: null,
        recentRuns: pushRunRecord(task.recentRuns, {
          runId,
          conversationId: target.conversation.id,
          triggeredAt: nowIso,
          finishedAt: null,
          trigger: "manual",
          status: "running",
          summary: null,
          error: null,
        }),
        updatedAt: nowIso,
      };
      await tx.put("scheduledTasks", updated);
      return { task: updated, runId, conversationId: target.conversation.id };
    });
  }

  processDue(nowMs = Date.now(), missedRunGraceMs = DEFAULT_MISSED_RUN_GRACE_MS): Promise<ProcessDueResult> {
    const nowIso = new Date(nowMs).toISOString();
    return this.runtime.tx(async (tx) => {
      const result: ProcessDueResult = {
        triggered: [],
        skipped: [],
        failed: [],
        reconciled: 0,
      };
      const items = await tx.list("scheduledTasks");
      for (const item of items) {
        const reconciled = await this.reconcileTaskInTx(tx, item, nowIso);
        const task = reconciled.task;
        let dirty = reconciled.changed;
        if (reconciled.changed) result.reconciled++;

        if (!task.enabled || task.nextRunAt === null) {
          if (dirty) await tx.put("scheduledTasks", task);
          continue;
        }

        const dueMs = Date.parse(task.nextRunAt);
        if (!Number.isFinite(dueMs) || dueMs > nowMs) {
          if (dirty) await tx.put("scheduledTasks", task);
          continue;
        }

        const nextAfter =
          task.schedule.kind === "once" ? null : computeNextRunAt(task.schedule, task.timezone, nowMs);
        const nextEnabled = task.schedule.kind === "once" ? false : task.enabled;

        // Safe missed-run policy: do not burst-fire stale schedules after prolonged offline period.
        if (nowMs - dueMs > missedRunGraceMs) {
          const reason = "missed_schedule_window";
          const updated: ScheduledTask = {
            ...task,
            enabled: nextEnabled,
            nextRunAt: nextAfter,
            lastStatus: task.lastStatus === "running" ? "running" : "skipped",
            lastError: reason,
            recentRuns: pushRunRecord(task.recentRuns, {
              runId: null,
              conversationId: task.conversationId,
              triggeredAt: nowIso,
              finishedAt: nowIso,
              trigger: "schedule",
              status: "skipped",
              summary: null,
              error: reason,
            }),
            updatedAt: nowIso,
          };
          await tx.put("scheduledTasks", updated);
          result.skipped.push({
            workspaceId: this.runtime.workspaceId,
            taskId: task.id,
            reason,
          });
          continue;
        }

        // Overlap guard: never stack a new run while the task's previous run is still active.
        if (await this.hasActiveRunInTx(tx, task)) {
          const reason = "previous_run_still_active";
          const updated: ScheduledTask = {
            ...task,
            enabled: nextEnabled,
            nextRunAt: nextAfter,
            lastError: reason,
            recentRuns: pushRunRecord(task.recentRuns, {
              runId: null,
              conversationId: task.lastConversationId,
              triggeredAt: nowIso,
              finishedAt: nowIso,
              trigger: "schedule",
              status: "skipped",
              summary: null,
              error: reason,
            }),
            updatedAt: nowIso,
          };
          await tx.put("scheduledTasks", updated);
          result.skipped.push({
            workspaceId: this.runtime.workspaceId,
            taskId: task.id,
            reason,
          });
          continue;
        }

        const target = await this.resolveTargetConversationInTx(tx, task, nowMs);
        if (!target.ok) {
          const status = target.code === "target_session_busy" ? "skipped" : "failed";
          const updated: ScheduledTask = {
            ...task,
            enabled: nextEnabled,
            nextRunAt: nextAfter,
            lastStatus: status,
            lastError: target.code,
            recentRuns: pushRunRecord(task.recentRuns, {
              runId: null,
              conversationId: task.conversationId,
              triggeredAt: nowIso,
              finishedAt: nowIso,
              trigger: "schedule",
              status,
              summary: null,
              error: target.code,
            }),
            updatedAt: nowIso,
          };
          await tx.put("scheduledTasks", updated);
          if (status === "skipped") {
            result.skipped.push({
              workspaceId: this.runtime.workspaceId,
              taskId: task.id,
              reason: target.code,
            });
          } else {
            result.failed.push({
              workspaceId: this.runtime.workspaceId,
              taskId: task.id,
              reason: target.code,
            });
          }
          continue;
        }

        const runId = await this.runtime.enqueueFreshRunInTx(tx, target.conversation, task.prompt);
        const updated: ScheduledTask = {
          ...task,
          enabled: nextEnabled,
          nextRunAt: nextAfter,
          lastRunAt: nowIso,
          lastRunId: runId,
          lastConversationId: target.conversation.id,
          lastStatus: "running",
          lastError: null,
          recentRuns: pushRunRecord(task.recentRuns, {
            runId,
            conversationId: target.conversation.id,
            triggeredAt: nowIso,
            finishedAt: null,
            trigger: "schedule",
            status: "running",
            summary: null,
            error: null,
          }),
          updatedAt: nowIso,
        };
        await tx.put("scheduledTasks", updated);
        result.triggered.push({
          workspaceId: this.runtime.workspaceId,
          taskId: task.id,
          runId,
          conversationId: target.conversation.id,
        });
        dirty = false;
      }
      return result;
    });
  }
}
