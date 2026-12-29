import type { Entity } from "./index.ts";
import { RuntimeError, record, text, uuid } from "./index.ts";

export const MAX_SCHEDULED_TASK_RECENT_RUNS = 20;
export const MAX_INTERVAL_MINUTES = 43200;

export type TaskSchedule =
  | { kind: "once"; runAt: string }
  | { kind: "interval"; everyMinutes: number }
  | { kind: "daily"; time: string }
  | { kind: "weekly"; daysOfWeek: number[]; time: string }
  | { kind: "cron"; expression: string };

export type ScheduledTaskSchedule = TaskSchedule;
export type ScheduledTaskSessionMode = "new" | "reuse";
export type ScheduledTaskRunStatus =
  | "idle"
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "suspended"
  | "skipped";

export interface ScheduledTaskRunRecord {
  runId: string | null;
  conversationId: string | null;
  triggeredAt: string;
  finishedAt: string | null;
  trigger: "schedule" | "manual";
  status: Exclude<ScheduledTaskRunStatus, "idle">;
  summary: string | null;
  error: string | null;
}

export interface ScheduledTask extends Entity {
  name: string;
  prompt: string;
  sessionMode: ScheduledTaskSessionMode;
  conversationId: string | null;
  schedule: TaskSchedule;
  timezone: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastConversationId: string | null;
  lastStatus: ScheduledTaskRunStatus;
  lastError: string | null;
  recentRuns: ScheduledTaskRunRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduledTaskInput {
  workspaceId?: string;
  name: string;
  prompt: string;
  sessionMode?: ScheduledTaskSessionMode;
  conversationId?: string | null;
  schedule: TaskSchedule;
  timezone?: string;
  enabled?: boolean;
}

export interface UpdateScheduledTaskInput {
  name?: string;
  prompt?: string;
  sessionMode?: ScheduledTaskSessionMode;
  conversationId?: string | null;
  schedule?: TaskSchedule;
  timezone?: string;
  enabled?: boolean;
}

export interface ScheduledTaskListResponse {
  tasks: ScheduledTask[];
}

export interface ScheduledTaskTriggerResponse {
  task: ScheduledTask;
  runId: string;
  conversationId: string;
}

export interface ScheduledTaskRunsResponse {
  taskId: string;
  runs: ScheduledTaskRunRecord[];
}

export interface ParsedCronField {
  wildcard: boolean;
  values: ReadonlySet<number>;
}

export interface ParsedCronExpression {
  minute: ParsedCronField;
  hour: ParsedCronField;
  dayOfMonth: ParsedCronField;
  month: ParsedCronField;
  dayOfWeek: ParsedCronField;
}

function parseCronNumber(raw: string, min: number, max: number, allowSevenAsZero: boolean): number {
  if (!/^\d+$/.test(raw)) throw new RuntimeError("invalid_cron_expression", 400);
  const parsed = Number(raw);
  const effectiveMax = allowSevenAsZero ? Math.max(max, 7) : max;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > effectiveMax) {
    throw new RuntimeError("invalid_cron_expression", 400);
  }
  return parsed;
}

function parseCronField(raw: string, min: number, max: number, allowSevenAsZero = false): ParsedCronField {
  if (!raw) throw new RuntimeError("invalid_cron_expression", 400);
  const trimmed = raw.trim();
  const wildcard = trimmed === "*";
  const values = new Set<number>();

  for (const segment of trimmed.split(",")) {
    if (!segment) throw new RuntimeError("invalid_cron_expression", 400);
    const stepParts = segment.split("/");
    if (stepParts.length > 2) throw new RuntimeError("invalid_cron_expression", 400);
    const rangePart = stepParts[0] ?? "";
    const stepRaw = stepParts[1];
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) throw new RuntimeError("invalid_cron_expression", 400);
      step = Number(stepRaw);
      if (!Number.isSafeInteger(step) || step < 1) {
        throw new RuntimeError("invalid_cron_expression", 400);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const bounds = rangePart.split("-");
      if (bounds.length !== 2) throw new RuntimeError("invalid_cron_expression", 400);
      start = parseCronNumber(bounds[0] ?? "", min, max, allowSevenAsZero);
      end = parseCronNumber(bounds[1] ?? "", min, max, allowSevenAsZero);
      if (allowSevenAsZero && start === 7) start = 0;
      if (start > end) throw new RuntimeError("invalid_cron_expression", 400);
    } else {
      const single = parseCronNumber(rangePart, min, max, allowSevenAsZero);
      start = single;
      end = stepRaw !== undefined ? max : single;
      if (allowSevenAsZero && start === 7 && stepRaw !== undefined) start = 0;
    }

    for (let value = start; value <= end; value += step) {
      values.add(allowSevenAsZero && value === 7 ? 0 : value);
    }
  }

  if (values.size === 0) throw new RuntimeError("invalid_cron_expression", 400);
  return { wildcard, values };
}

export function parseCronExpression(expression: string): ParsedCronExpression {
  const cleaned = text(expression, 200).trim().replace(/\s+/g, " ");
  const fields = cleaned.split(" ");
  if (fields.length !== 5) throw new RuntimeError("invalid_cron_expression", 400);
  return {
    minute: parseCronField(fields[0] ?? "", 0, 59, false),
    hour: parseCronField(fields[1] ?? "", 0, 23, false),
    dayOfMonth: parseCronField(fields[2] ?? "", 1, 31, false),
    month: parseCronField(fields[3] ?? "", 1, 12, false),
    dayOfWeek: parseCronField(fields[4] ?? "", 0, 6, true),
  };
}

export function validateTimezone(value: unknown): string {
  const tz = text(value, 100).trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new RuntimeError("invalid_timezone", 400);
  }
  return tz;
}

export function parseTimeOfDay(value: unknown): string {
  const raw = text(value, 10).trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw);
  if (!match) throw new RuntimeError("invalid_schedule_time", 400);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (
    !Number.isSafeInteger(hour) ||
    !Number.isSafeInteger(minute) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59
  ) {
    throw new RuntimeError("invalid_schedule_time", 400);
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function parseIsoTimestamp(value: unknown, code: string): string {
  const raw = text(value, 64).trim();
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new RuntimeError(code, 400);
  return new Date(parsed).toISOString();
}

export function parseTaskSchedule(value: unknown): TaskSchedule {
  const input = record(value);
  const kind = input.kind;
  if (kind === "once") {
    return {
      kind: "once",
      runAt: parseIsoTimestamp(input.runAt, "invalid_schedule_run_at"),
    };
  }
  if (kind === "interval") {
    const everyMinutes = Number(input.everyMinutes);
    if (!Number.isSafeInteger(everyMinutes) || everyMinutes < 1 || everyMinutes > MAX_INTERVAL_MINUTES) {
      throw new RuntimeError("invalid_schedule_interval", 400);
    }
    return { kind: "interval", everyMinutes };
  }
  if (kind === "daily") {
    return { kind: "daily", time: parseTimeOfDay(input.time) };
  }
  if (kind === "weekly") {
    if (!Array.isArray(input.daysOfWeek) || input.daysOfWeek.length === 0 || input.daysOfWeek.length > 7) {
      throw new RuntimeError("invalid_schedule_days", 400);
    }
    const days = new Set<number>();
    for (const rawDay of input.daysOfWeek) {
      const day = Number(rawDay);
      if (!Number.isSafeInteger(day) || day < 0 || day > 6) {
        throw new RuntimeError("invalid_schedule_days", 400);
      }
      days.add(day);
    }
    return {
      kind: "weekly",
      daysOfWeek: [...days].sort((a, b) => a - b),
      time: parseTimeOfDay(input.time),
    };
  }
  if (kind === "cron") {
    const expression = text(input.expression, 200).trim().replace(/\s+/g, " ");
    parseCronExpression(expression);
    return { kind: "cron", expression };
  }
  throw new RuntimeError("invalid_schedule_kind", 400);
}

const VALID_RUN_STATUSES = new Set<string>([
  "idle",
  "running",
  "completed",
  "failed",
  "stopped",
  "suspended",
  "skipped",
]);

const VALID_HISTORY_STATUSES = new Set<string>([
  "running",
  "completed",
  "failed",
  "stopped",
  "suspended",
  "skipped",
]);

export function validateScheduledTask(value: unknown): void {
  const row = record(value);
  text(row.name, 120);
  text(row.prompt, 8000);
  if (row.sessionMode !== "new" && row.sessionMode !== "reuse") {
    throw new RuntimeError("invalid_scheduled_task_session_mode", 400);
  }
  if (row.conversationId !== null) uuid(row.conversationId);
  if (row.sessionMode === "reuse" && row.conversationId === null) {
    throw new RuntimeError("scheduled_task_conversation_required", 400);
  }
  parseTaskSchedule(row.schedule);
  validateTimezone(row.timezone);
  if (typeof row.enabled !== "boolean") throw new RuntimeError("invalid_scheduled_task_enabled", 400);
  if (row.nextRunAt !== null) parseIsoTimestamp(row.nextRunAt, "invalid_scheduled_task_next_run_at");
  if (row.lastRunAt !== null) parseIsoTimestamp(row.lastRunAt, "invalid_scheduled_task_last_run_at");
  if (row.lastRunId !== null) uuid(row.lastRunId);
  if (row.lastConversationId !== null) uuid(row.lastConversationId);
  if (typeof row.lastStatus !== "string" || !VALID_RUN_STATUSES.has(row.lastStatus)) {
    throw new RuntimeError("invalid_scheduled_task_status", 400);
  }
  if (row.lastError !== null && (typeof row.lastError !== "string" || row.lastError.length > 2000)) {
    throw new RuntimeError("invalid_scheduled_task_error", 400);
  }
  if (!Array.isArray(row.recentRuns) || row.recentRuns.length > MAX_SCHEDULED_TASK_RECENT_RUNS) {
    throw new RuntimeError("invalid_scheduled_task_runs", 400);
  }
  for (const entry of row.recentRuns) {
    const item = record(entry);
    if (item.runId !== null) uuid(item.runId);
    if (item.conversationId !== null) uuid(item.conversationId);
    parseIsoTimestamp(item.triggeredAt, "invalid_scheduled_task_triggered_at");
    if (item.finishedAt !== null) parseIsoTimestamp(item.finishedAt, "invalid_scheduled_task_finished_at");
    if (item.trigger !== "schedule" && item.trigger !== "manual") {
      throw new RuntimeError("invalid_scheduled_task_trigger", 400);
    }
    if (typeof item.status !== "string" || !VALID_HISTORY_STATUSES.has(item.status)) {
      throw new RuntimeError("invalid_scheduled_task_run_status", 400);
    }
    if (item.summary !== null && (typeof item.summary !== "string" || item.summary.length > 4000)) {
      throw new RuntimeError("invalid_scheduled_task_run_summary", 400);
    }
    if (item.error !== null && (typeof item.error !== "string" || item.error.length > 2000)) {
      throw new RuntimeError("invalid_scheduled_task_run_error", 400);
    }
  }
  parseIsoTimestamp(row.createdAt, "invalid_scheduled_task_created_at");
  parseIsoTimestamp(row.updatedAt, "invalid_scheduled_task_updated_at");
}
