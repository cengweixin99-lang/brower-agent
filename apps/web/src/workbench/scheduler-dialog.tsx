import type {
  CreateScheduledTaskInput,
  ScheduledTask,
  ScheduledTaskListResponse,
  ScheduledTaskRunStatus,
  ScheduledTaskSessionMode,
  ScheduledTaskTriggerResponse,
  TaskSchedule,
  UpdateScheduledTaskInput,
  WorkspaceTreeNode,
} from "@pba/contracts/workbench";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../ui.tsx";

export interface SchedulerDialogProps {
  open: boolean;
  workspaces: WorkspaceTreeNode[];
  activeWorkspaceId: string;
  connected: boolean;
  onClose: () => void;
  onTasksChanged?: (tasks: ScheduledTask[]) => void;
  onRunTriggered?: () => void;
  onJumpToSession: (workspaceId: string, conversationId: string) => void;
}

type ScheduleKind = TaskSchedule["kind"];

const WEEKDAYS: { day: number; label: string }[] = [
  { day: 1, label: "一" },
  { day: 2, label: "二" },
  { day: 3, label: "三" },
  { day: 4, label: "四" },
  { day: 5, label: "五" },
  { day: 6, label: "六" },
  { day: 0, label: "日" },
];

const SCHEDULE_KIND_OPTIONS: { id: ScheduleKind; label: string }[] = [
  { id: "daily", label: "每天" },
  { id: "weekly", label: "每周" },
  { id: "interval", label: "间隔" },
  { id: "once", label: "单次" },
  { id: "cron", label: "Cron" },
];

const COMMON_TIMEZONES = [
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Singapore",
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
];

function detectLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  } catch {
    return "Asia/Shanghai";
  }
}

function toDatetimeLocalValue(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function defaultOnceDatetimeLocal(): string {
  const target = new Date(Date.now() + 10 * 60 * 1000);
  return toDatetimeLocalValue(target.toISOString());
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  try {
    return date.toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return iso;
  }
}

function formatScheduleSummary(schedule: TaskSchedule): string {
  if (schedule.kind === "daily") {
    return `每天 ${schedule.time}`;
  }
  if (schedule.kind === "weekly") {
    const names = WEEKDAYS.filter((d) => schedule.daysOfWeek.includes(d.day)).map((d) => `周${d.label}`);
    return `${names.join("、")} ${schedule.time}`;
  }
  if (schedule.kind === "interval") {
    if (schedule.everyMinutes % 60 === 0 && schedule.everyMinutes >= 60) {
      return `每 ${schedule.everyMinutes / 60} 小时`;
    }
    return `每 ${schedule.everyMinutes} 分钟`;
  }
  if (schedule.kind === "once") {
    return `单次 ${formatDateTime(schedule.runAt)}`;
  }
  return `Cron: ${schedule.expression}`;
}

function statusLabel(status: ScheduledTaskRunStatus): string {
  switch (status) {
    case "idle":
      return "待执行";
    case "running":
      return "执行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "stopped":
      return "已停止";
    case "suspended":
      return "等待处理";
    case "skipped":
      return "已跳过";
  }
}

function translateSchedulerError(raw: string): string {
  if (raw.includes("scheduler_endpoint_unavailable"))
    return "定时任务接口尚未就绪，请重启 Browse Agent 桌面端 / 后端服务后再试。";
  if (raw.includes("schedule_in_past")) return "执行时间已过期，请选择未来的时间。";
  if (raw.includes("scheduled_task_already_running") || raw.includes("previous_run_still_active"))
    return "该定时任务正在执行中，请等待当前轮次结束。";
  if (raw.includes("missed_schedule_window")) return "错过了计划执行窗口（应用离线超时），已自动顺延至下次。";
  if (raw.includes("invalid_cron_expression"))
    return "Cron 表达式无效，需要标准 5 位格式（分 时 日 月 周）。";
  if (raw.includes("invalid_schedule_interval")) return "间隔时间需在 1 分钟至 30 天之间。";
  if (raw.includes("invalid_schedule_days")) return "请至少选择一周中的一天。";
  if (raw.includes("invalid_timezone")) return "时区标识无效，例如 Asia/Shanghai。";
  if (raw.includes("target_session_busy")) return "目标会话正在执行其他任务，暂无法触发。";
  if (
    raw.includes("target_session_unavailable") ||
    raw.includes("conversation_archived") ||
    raw.includes("conversation_not_found")
  )
    return "目标会话不存在或已归档，请重新选择。";
  return raw;
}

interface EditorDraft {
  editingId: string | null;
  name: string;
  prompt: string;
  workspaceId: string;
  sessionMode: ScheduledTaskSessionMode;
  conversationId: string;
  scheduleKind: ScheduleKind;
  time: string;
  daysOfWeek: number[];
  intervalValue: string;
  intervalUnit: "minutes" | "hours";
  onceRunAt: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
}

function createEmptyDraft(defaultWorkspaceId: string): EditorDraft {
  return {
    editingId: null,
    name: "",
    prompt: "",
    workspaceId: defaultWorkspaceId,
    sessionMode: "new",
    conversationId: "",
    scheduleKind: "daily",
    time: "09:00",
    daysOfWeek: [1, 2, 3, 4, 5],
    intervalValue: "30",
    intervalUnit: "minutes",
    onceRunAt: defaultOnceDatetimeLocal(),
    cronExpression: "0 9 * * 1-5",
    timezone: detectLocalTimezone(),
    enabled: true,
  };
}

function draftFromTask(task: ScheduledTask): EditorDraft {
  const base = createEmptyDraft(task.workspaceId);
  base.editingId = task.id;
  base.name = task.name;
  base.prompt = task.prompt;
  base.sessionMode = task.sessionMode;
  base.conversationId = task.conversationId ?? "";
  base.scheduleKind = task.schedule.kind;
  base.timezone = task.timezone;
  base.enabled = task.enabled;

  if (task.schedule.kind === "daily") {
    base.time = task.schedule.time;
  } else if (task.schedule.kind === "weekly") {
    base.time = task.schedule.time;
    base.daysOfWeek = [...task.schedule.daysOfWeek];
  } else if (task.schedule.kind === "interval") {
    if (task.schedule.everyMinutes >= 60 && task.schedule.everyMinutes % 60 === 0) {
      base.intervalValue = String(task.schedule.everyMinutes / 60);
      base.intervalUnit = "hours";
    } else {
      base.intervalValue = String(task.schedule.everyMinutes);
      base.intervalUnit = "minutes";
    }
  } else if (task.schedule.kind === "once") {
    base.onceRunAt = toDatetimeLocalValue(task.schedule.runAt);
  } else if (task.schedule.kind === "cron") {
    base.cronExpression = task.schedule.expression;
  }
  return base;
}

function buildScheduleFromDraft(draft: EditorDraft): { schedule?: TaskSchedule; error?: string } {
  if (draft.scheduleKind === "daily") {
    if (!/^\d{2}:\d{2}$/.test(draft.time)) return { error: "请选择有效的执行时间。" };
    return { schedule: { kind: "daily", time: draft.time } };
  }
  if (draft.scheduleKind === "weekly") {
    if (draft.daysOfWeek.length === 0) return { error: "请至少选择一个星期。" };
    if (!/^\d{2}:\d{2}$/.test(draft.time)) return { error: "请选择有效的执行时间。" };
    return {
      schedule: {
        kind: "weekly",
        daysOfWeek: [...draft.daysOfWeek].sort((a, b) => a - b),
        time: draft.time,
      },
    };
  }
  if (draft.scheduleKind === "interval") {
    const num = Number(draft.intervalValue);
    if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) {
      return { error: "请输入正整数间隔。" };
    }
    const everyMinutes = draft.intervalUnit === "hours" ? num * 60 : num;
    if (everyMinutes > 43200) {
      return { error: "最大间隔不能超过 30 天（43200 分钟）。" };
    }
    return { schedule: { kind: "interval", everyMinutes } };
  }
  if (draft.scheduleKind === "once") {
    if (!draft.onceRunAt) return { error: "请选择执行日期与时间。" };
    const parsed = new Date(draft.onceRunAt);
    if (!Number.isFinite(parsed.getTime())) return { error: "日期时间格式无效。" };
    return { schedule: { kind: "once", runAt: parsed.toISOString() } };
  }
  const expr = draft.cronExpression.trim();
  if (!expr) return { error: "请输入 5 位 Cron 表达式。" };
  return { schedule: { kind: "cron", expression: expr } };
}

export function SchedulerDialog({
  open,
  workspaces,
  activeWorkspaceId,
  connected,
  onClose,
  onTasksChanged,
  onRunTriggered,
  onJumpToSession,
}: SchedulerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [tasks, setTasks] = useState<ScheduledTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [mode, setMode] = useState<"list" | "form">("list");
  const [draft, setDraft] = useState<EditorDraft>(() =>
    createEmptyDraft(activeWorkspaceId || workspaces[0]?.id || ""),
  );
  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState("");
  const [runningId, setRunningId] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState("");
  const [deletingId, setDeletingId] = useState("");
  const [expandedRunsId, setExpandedRunsId] = useState("");

  const fetchTasks = useCallback(
    async (signal?: AbortSignal) => {
      const response = await fetch("/workbench-api/scheduled-tasks?scope=all", {
        signal: signal ?? AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        if (response.status === 404) throw new Error("scheduler_endpoint_unavailable");
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${response.status}`);
      }
      const data = (await response.json()) as ScheduledTaskListResponse;
      setTasks(data.tasks);
      onTasksChanged?.(data.tasks);
    },
    [onTasksChanged],
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      setMode("list");
      setError("");
      setNotice("");
      setConfirmDeleteId("");
      setLoading(true);
      void fetchTasks()
        .catch((e) => setError(`加载定时任务失败：${translateSchedulerError(String(e))}`))
        .finally(() => setLoading(false));
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, fetchTasks]);

  useEffect(() => {
    if (!open || !connected) return;
    let disposed = false;
    let timer = 0;
    const poll = async () => {
      try {
        await fetchTasks();
      } catch {
        // Keep current list on transient poll failure.
      } finally {
        if (!disposed) {
          timer = window.setTimeout(() => {
            void poll();
          }, 5000);
        }
      }
    };
    timer = window.setTimeout(() => {
      void poll();
    }, 5000);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [open, connected, fetchTasks]);

  const workspaceById = new Map(workspaces.map((ws) => [ws.id, ws]));
  const selectedWorkspace = workspaceById.get(draft.workspaceId) ?? workspaces[0];
  const reusableSessions = (selectedWorkspace?.conversations ?? []).filter((c) => !c.archived);

  function openCreateForm() {
    setError("");
    setNotice("");
    setDraft(createEmptyDraft(activeWorkspaceId || workspaces[0]?.id || ""));
    setMode("form");
  }

  function openEditForm(task: ScheduledTask) {
    setError("");
    setNotice("");
    setDraft(draftFromTask(task));
    setMode("form");
  }

  async function handleToggleEnabled(task: ScheduledTask) {
    if (togglingId) return;
    setTogglingId(task.id);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/workbench-api/scheduled-tasks/${encodeURIComponent(task.id)}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-pba-workspace-id": task.workspaceId,
        },
        body: JSON.stringify({ enabled: !task.enabled } satisfies UpdateScheduledTaskInput),
        signal: AbortSignal.timeout(10000),
      });
      const data = (await response.json().catch(() => ({}))) as ScheduledTask & { error?: string };
      if (!response.ok) {
        if (response.status === 404) throw new Error("scheduler_endpoint_unavailable");
        throw new Error(data.error ?? `HTTP ${response.status}`);
      }
      await fetchTasks();
    } catch (e) {
      setError(`更新状态失败：${translateSchedulerError(e instanceof Error ? e.message : String(e))}`);
    } finally {
      setTogglingId("");
    }
  }

  async function handleRunNow(task: ScheduledTask) {
    if (runningId) return;
    setRunningId(task.id);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/workbench-api/scheduled-tasks/${encodeURIComponent(task.id)}/run`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-pba-workspace-id": task.workspaceId,
        },
        body: "{}",
        signal: AbortSignal.timeout(12000),
      });
      const data = (await response.json().catch(() => ({}))) as ScheduledTaskTriggerResponse & {
        error?: string;
      };
      if (!response.ok) {
        if (response.status === 404) throw new Error("scheduler_endpoint_unavailable");
        throw new Error(data.error ?? `HTTP ${response.status}`);
      }
      setNotice(`已触发「${task.name}」执行。`);
      await fetchTasks();
      onRunTriggered?.();
    } catch (e) {
      setError(`立即运行失败：${translateSchedulerError(e instanceof Error ? e.message : String(e))}`);
    } finally {
      setRunningId("");
    }
  }

  async function handleDelete(task: ScheduledTask) {
    if (deletingId) return;
    setDeletingId(task.id);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/workbench-api/scheduled-tasks/${encodeURIComponent(task.id)}`, {
        method: "DELETE",
        headers: { "x-pba-workspace-id": task.workspaceId },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        if (response.status === 404) throw new Error("scheduler_endpoint_unavailable");
        const data = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(data.error ?? `HTTP ${response.status}`);
      }
      setConfirmDeleteId("");
      setNotice(`已删除定时任务「${task.name}」。`);
      await fetchTasks();
    } catch (e) {
      setError(`删除失败：${translateSchedulerError(e instanceof Error ? e.message : String(e))}`);
    } finally {
      setDeletingId("");
    }
  }

  async function handleSubmitForm(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const name = draft.name.trim();
    const prompt = draft.prompt.trim();
    if (!name) {
      setError("请填写任务名称。");
      return;
    }
    if (!prompt) {
      setError("请填写需要 Agent 自动执行的指令内容。");
      return;
    }
    if (draft.sessionMode === "reuse" && !draft.conversationId) {
      setError("选择复用会话时，请指定一个未归档会话。");
      return;
    }
    const built = buildScheduleFromDraft(draft);
    if (!built.schedule) {
      setError(built.error ?? "调度规则无效。");
      return;
    }

    setSaving(true);
    setError("");
    setNotice("");
    try {
      if (draft.editingId) {
        const payload: UpdateScheduledTaskInput = {
          name,
          prompt,
          sessionMode: draft.sessionMode,
          conversationId: draft.sessionMode === "reuse" ? draft.conversationId : null,
          schedule: built.schedule,
          timezone: draft.timezone.trim() || detectLocalTimezone(),
          enabled: draft.enabled,
        };
        const response = await fetch(
          `/workbench-api/scheduled-tasks/${encodeURIComponent(draft.editingId)}`,
          {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              "x-pba-workspace-id": draft.workspaceId,
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10000),
          },
        );
        const data = (await response.json().catch(() => ({}))) as ScheduledTask & { error?: string };
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
        setNotice(`已保存定时任务「${data.name}」。`);
      } else {
        const payload: CreateScheduledTaskInput = {
          workspaceId: draft.workspaceId,
          name,
          prompt,
          sessionMode: draft.sessionMode,
          conversationId: draft.sessionMode === "reuse" ? draft.conversationId : null,
          schedule: built.schedule,
          timezone: draft.timezone.trim() || detectLocalTimezone(),
          enabled: draft.enabled,
        };
        const response = await fetch("/workbench-api/scheduled-tasks", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-pba-workspace-id": draft.workspaceId,
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10000),
        });
        const data = (await response.json().catch(() => ({}))) as ScheduledTask & { error?: string };
        if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
        setNotice(`已创建定时任务「${data.name}」。`);
      }
      await fetchTasks();
      setMode("list");
    } catch (e) {
      setError(`保存失败：${translateSchedulerError(e instanceof Error ? e.message : String(e))}`);
    } finally {
      setSaving(false);
    }
  }

  function toggleWeekday(day: number) {
    setDraft((prev) => {
      const exists = prev.daysOfWeek.includes(day);
      const nextDays = exists
        ? prev.daysOfWeek.filter((d) => d !== day)
        : [...prev.daysOfWeek, day].sort((a, b) => a - b);
      return { ...prev, daysOfWeek: nextDays };
    });
  }

  const enabledCount = tasks.filter((t) => t.enabled).length;

  return (
    <dialog
      ref={dialogRef}
      className="wb-scheduler-dialog"
      aria-label="定时任务管理"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <div className="wb-scheduler-shell">
        <header className="wb-settings-head wb-scheduler-head">
          <div className="wb-scheduler-head-left">
            <span className="wb-scheduler-head-icon" aria-hidden="true">
              <Icon name="clock" className="wb-scheduler-head-glyph" />
            </span>
            <div>
              <h3>{mode === "form" ? (draft.editingId ? "编辑定时任务" : "新建定时任务") : "定时任务"}</h3>
              <p>
                {mode === "form"
                  ? "到达设定时间后自动拉起浏览器 Agent 执行任务，运行结果保留在对应会话中。"
                  : `共 ${tasks.length} 个任务 · ${enabledCount} 个已启用 · 按计划自动执行网页操作`}
              </p>
            </div>
          </div>
          <div className="wb-scheduler-head-right">
            {mode === "list" ? (
              <button type="button" className="wb-btn-primary" disabled={!connected} onClick={openCreateForm}>
                <Icon name="plus" />
                <span>新建定时任务</span>
              </button>
            ) : (
              <button
                type="button"
                className="wb-btn-secondary"
                disabled={saving}
                onClick={() => {
                  setMode("list");
                  setError("");
                }}
              >
                返回列表
              </button>
            )}
            <button type="button" className="wb-alert-dismiss" aria-label="关闭定时任务" onClick={onClose}>
              ×
            </button>
          </div>
        </header>

        <div className="wb-scheduler-body">
          {error && (
            <p className="wb-settings-feedback" data-ok="false" role="alert">
              {error}
            </p>
          )}
          {notice && (
            <p className="wb-settings-feedback" data-ok="true" role="status">
              {notice}
            </p>
          )}

          {mode === "list" ? (
            loading && tasks.length === 0 ? (
              <p className="wb-settings-loading">正在加载定时任务…</p>
            ) : tasks.length === 0 ? (
              <div className="wb-scheduler-empty">
                <span className="wb-empty-icon" aria-hidden="true">
                  <Icon name="calendar" />
                </span>
                <strong>暂无定时任务</strong>
                <p>创建定时任务后，Agent 会在指定时间自动打开浏览器、执行巡检或汇总网页内容。</p>
                <button
                  type="button"
                  className="wb-btn-primary"
                  disabled={!connected}
                  onClick={openCreateForm}
                >
                  <Icon name="plus" />
                  创建首个定时任务
                </button>
              </div>
            ) : (
              <ul className="wb-scheduler-list">
                {tasks.map((task) => {
                  const wsName = workspaceById.get(task.workspaceId)?.name ?? "工作区";
                  const jumpConvId = task.lastConversationId ?? task.conversationId;
                  const isConfirming = confirmDeleteId === task.id;
                  const runsOpen = expandedRunsId === task.id;
                  return (
                    <li
                      key={task.id}
                      className="wb-scheduler-card"
                      data-enabled={task.enabled ? "true" : "false"}
                    >
                      <div className="wb-scheduler-card-top">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={task.enabled}
                          aria-label={
                            task.enabled ? `停用定时任务 ${task.name}` : `启用定时任务 ${task.name}`
                          }
                          className="wb-switch"
                          data-checked={task.enabled ? "true" : "false"}
                          disabled={!connected || togglingId === task.id}
                          onClick={() => void handleToggleEnabled(task)}
                        >
                          <span className="wb-switch-thumb" />
                        </button>

                        <div className="wb-scheduler-card-title">
                          <strong>{task.name}</strong>
                          <div className="wb-scheduler-badges">
                            <span className="wb-scheduler-chip">{wsName}</span>
                            <span className="wb-scheduler-chip">{formatScheduleSummary(task.schedule)}</span>
                            <span className="wb-scheduler-chip">
                              {task.sessionMode === "reuse" ? "复用会话" : "每次新建会话"}
                            </span>
                            <span className="wb-scheduler-status" data-status={task.lastStatus}>
                              {statusLabel(task.lastStatus)}
                            </span>
                          </div>
                        </div>

                        <div className="wb-scheduler-card-actions">
                          <button
                            type="button"
                            className="wb-btn-secondary wb-scheduler-act-btn"
                            disabled={!connected || runningId === task.id || task.lastStatus === "running"}
                            onClick={() => void handleRunNow(task)}
                          >
                            {runningId === task.id ? "触发中…" : "立即运行"}
                          </button>
                          <button
                            type="button"
                            className="wb-btn-secondary wb-scheduler-act-btn"
                            disabled={!connected}
                            onClick={() => openEditForm(task)}
                          >
                            编辑
                          </button>
                          {isConfirming ? (
                            <span className="wb-profile-clear-confirm">
                              <button
                                type="button"
                                className="wb-profile-clear-confirm-btn"
                                disabled={deletingId === task.id}
                                onClick={() => void handleDelete(task)}
                              >
                                {deletingId === task.id ? "删除中…" : "确认删除"}
                              </button>
                              <button
                                type="button"
                                className="wb-profile-clear-cancel-btn"
                                disabled={deletingId === task.id}
                                onClick={() => setConfirmDeleteId("")}
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="wb-profile-clear-btn"
                              disabled={!connected}
                              onClick={() => setConfirmDeleteId(task.id)}
                            >
                              删除
                            </button>
                          )}
                        </div>
                      </div>

                      <p className="wb-scheduler-prompt" title={task.prompt}>
                        {task.prompt}
                      </p>

                      <div className="wb-scheduler-meta">
                        <span>
                          下次运行：
                          <strong>{task.enabled ? formatDateTime(task.nextRunAt) : "已停用"}</strong>
                        </span>
                        {task.lastRunAt && (
                          <span>
                            上次运行：<strong>{formatDateTime(task.lastRunAt)}</strong>
                          </span>
                        )}
                        <span className="wb-scheduler-tz">{task.timezone}</span>
                        <span className="wb-scheduler-meta-links">
                          {jumpConvId && (
                            <button
                              type="button"
                              className="wb-scheduler-link-btn"
                              onClick={() => {
                                onClose();
                                onJumpToSession(task.workspaceId, jumpConvId);
                              }}
                            >
                              查看会话 →
                            </button>
                          )}
                          {task.recentRuns.length > 0 && (
                            <button
                              type="button"
                              className="wb-scheduler-link-btn"
                              onClick={() => setExpandedRunsId(runsOpen ? "" : task.id)}
                            >
                              {runsOpen ? "收起记录" : `运行记录 (${task.recentRuns.length})`}
                            </button>
                          )}
                        </span>
                      </div>

                      {task.lastError && (
                        <p className="wb-scheduler-error-note" role="status">
                          最近提示：{translateSchedulerError(task.lastError)}
                        </p>
                      )}

                      {runsOpen && task.recentRuns.length > 0 && (
                        <ul className="wb-scheduler-runs">
                          {task.recentRuns.slice(0, 6).map((item) => (
                            <li
                              key={`${item.triggeredAt}:${item.runId ?? item.conversationId ?? item.status}`}
                              className="wb-scheduler-run-row"
                            >
                              <span className="wb-scheduler-status" data-status={item.status}>
                                {statusLabel(item.status)}
                              </span>
                              <span className="wb-scheduler-run-trigger">
                                {item.trigger === "manual" ? "手动" : "定时"}
                              </span>
                              <span className="wb-scheduler-run-time">
                                {formatDateTime(item.triggeredAt)}
                              </span>
                              <span
                                className="wb-scheduler-run-summary"
                                title={item.error ?? item.summary ?? ""}
                              >
                                {item.error ? translateSchedulerError(item.error) : (item.summary ?? "—")}
                              </span>
                              {item.conversationId && (
                                <button
                                  type="button"
                                  className="wb-scheduler-link-btn"
                                  onClick={() => {
                                    onClose();
                                    onJumpToSession(task.workspaceId, item.conversationId ?? "");
                                  }}
                                >
                                  打开
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )
          ) : (
            <form className="wb-scheduler-form" onSubmit={(event) => void handleSubmitForm(event)}>
              <div className="wb-settings-card">
                <label className="wb-settings-field">
                  <span>任务名称</span>
                  <input
                    type="text"
                    required
                    maxLength={120}
                    placeholder="例如：每日早报巡检 / 竞品价格采集"
                    value={draft.name}
                    onChange={(event) => setDraft((prev) => ({ ...prev, name: event.target.value }))}
                  />
                </label>

                <label className="wb-settings-field">
                  <span>自动执行指令（Prompt）</span>
                  <textarea
                    className="wb-scheduler-textarea"
                    required
                    rows={4}
                    maxLength={8000}
                    placeholder="描述需要浏览器 Agent 自动执行的完整步骤，例如：打开目标网页、提取最新数据并生成 Markdown 报告保存到工作区。"
                    value={draft.prompt}
                    onChange={(event) => setDraft((prev) => ({ ...prev, prompt: event.target.value }))}
                  />
                </label>
              </div>

              <div className="wb-settings-card">
                <div className="wb-settings-grid">
                  <label className="wb-settings-field">
                    <span>所属工作区</span>
                    <select
                      className="wb-settings-select"
                      value={draft.workspaceId}
                      disabled={Boolean(draft.editingId)}
                      onChange={(event) =>
                        setDraft((prev) => ({
                          ...prev,
                          workspaceId: event.target.value,
                          conversationId: "",
                        }))
                      }
                    >
                      {workspaces.map((ws) => (
                        <option key={ws.id} value={ws.id}>
                          {ws.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="wb-settings-field">
                    <span>会话策略</span>
                    <select
                      className="wb-settings-select"
                      value={draft.sessionMode}
                      onChange={(event) =>
                        setDraft((prev) => ({
                          ...prev,
                          sessionMode: event.target.value as ScheduledTaskSessionMode,
                        }))
                      }
                    >
                      <option value="new">每次触发新建独立会话（推荐）</option>
                      <option value="reuse">复用指定已有会话</option>
                    </select>
                  </label>
                </div>

                {draft.sessionMode === "reuse" && (
                  <label className="wb-settings-field">
                    <span>目标会话</span>
                    <select
                      className="wb-settings-select"
                      value={draft.conversationId}
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, conversationId: event.target.value }))
                      }
                    >
                      <option value="">请选择一个未归档会话…</option>
                      {reusableSessions.map((conv) => (
                        <option key={conv.id} value={conv.id}>
                          {conv.title}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <div className="wb-settings-card">
                <div className="wb-settings-field">
                  <span>调度周期</span>
                  <section className="wb-segmented" aria-label="调度周期类型">
                    {SCHEDULE_KIND_OPTIONS.map((option) => (
                      <button
                        key={option.id}
                        type="button"
                        aria-pressed={draft.scheduleKind === option.id}
                        className="wb-segmented-item"
                        data-active={draft.scheduleKind === option.id ? "true" : undefined}
                        onClick={() => setDraft((prev) => ({ ...prev, scheduleKind: option.id }))}
                      >
                        {option.label}
                      </button>
                    ))}
                  </section>
                </div>

                {draft.scheduleKind === "daily" && (
                  <label className="wb-settings-field">
                    <span>每天执行时间</span>
                    <input
                      type="time"
                      value={draft.time}
                      onChange={(event) => setDraft((prev) => ({ ...prev, time: event.target.value }))}
                    />
                  </label>
                )}

                {draft.scheduleKind === "weekly" && (
                  <>
                    <div className="wb-settings-field">
                      <span>每周重复</span>
                      <div className="wb-weekday-pills">
                        {WEEKDAYS.map((item) => {
                          const active = draft.daysOfWeek.includes(item.day);
                          return (
                            <button
                              key={item.day}
                              type="button"
                              className="wb-weekday-pill"
                              data-active={active ? "true" : undefined}
                              aria-pressed={active}
                              onClick={() => toggleWeekday(item.day)}
                            >
                              周{item.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <label className="wb-settings-field">
                      <span>执行时间</span>
                      <input
                        type="time"
                        value={draft.time}
                        onChange={(event) => setDraft((prev) => ({ ...prev, time: event.target.value }))}
                      />
                    </label>
                  </>
                )}

                {draft.scheduleKind === "interval" && (
                  <div className="wb-settings-grid">
                    <label className="wb-settings-field">
                      <span>每隔</span>
                      <input
                        type="number"
                        min={1}
                        max={draft.intervalUnit === "hours" ? 720 : 43200}
                        value={draft.intervalValue}
                        onChange={(event) =>
                          setDraft((prev) => ({ ...prev, intervalValue: event.target.value }))
                        }
                      />
                    </label>
                    <label className="wb-settings-field">
                      <span>单位</span>
                      <select
                        className="wb-settings-select"
                        value={draft.intervalUnit}
                        onChange={(event) =>
                          setDraft((prev) => ({
                            ...prev,
                            intervalUnit: event.target.value as "minutes" | "hours",
                          }))
                        }
                      >
                        <option value="minutes">分钟</option>
                        <option value="hours">小时</option>
                      </select>
                    </label>
                  </div>
                )}

                {draft.scheduleKind === "once" && (
                  <label className="wb-settings-field">
                    <span>单次执行时间（执行后自动停用）</span>
                    <input
                      type="datetime-local"
                      value={draft.onceRunAt}
                      onChange={(event) => setDraft((prev) => ({ ...prev, onceRunAt: event.target.value }))}
                    />
                  </label>
                )}

                {draft.scheduleKind === "cron" && (
                  <div className="wb-settings-field">
                    <span>5 位 Cron 表达式（分 时 日 月 周）</span>
                    <input
                      type="text"
                      value={draft.cronExpression}
                      placeholder="例如：0 9 * * 1-5"
                      onChange={(event) =>
                        setDraft((prev) => ({ ...prev, cronExpression: event.target.value }))
                      }
                    />
                    <div className="wb-cron-presets">
                      {[
                        { label: "工作日 09:00", expr: "0 9 * * 1-5" },
                        { label: "每小时整点", expr: "0 * * * *" },
                        { label: "每天 20:30", expr: "30 20 * * *" },
                      ].map((preset) => (
                        <button
                          key={preset.expr}
                          type="button"
                          className="wb-scheduler-chip wb-cron-preset-btn"
                          onClick={() => setDraft((prev) => ({ ...prev, cronExpression: preset.expr }))}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="wb-settings-grid">
                  <label className="wb-settings-field">
                    <span>时区</span>
                    <input
                      type="text"
                      list="wb-scheduler-tz-list"
                      value={draft.timezone}
                      onChange={(event) => setDraft((prev) => ({ ...prev, timezone: event.target.value }))}
                    />
                    <datalist id="wb-scheduler-tz-list">
                      {COMMON_TIMEZONES.map((tz) => (
                        <option key={tz} value={tz} />
                      ))}
                    </datalist>
                  </label>

                  <div className="wb-settings-field wb-scheduler-enable-field">
                    <span>启用状态</span>
                    <label className="wb-login-mode-toggle">
                      <input
                        type="checkbox"
                        checked={draft.enabled}
                        onChange={(event) => setDraft((prev) => ({ ...prev, enabled: event.target.checked }))}
                      />
                      <span>{draft.enabled ? "已启用，按计划自动触发" : "已暂停"}</span>
                    </label>
                  </div>
                </div>
              </div>

              <div className="wb-scheduler-form-foot">
                <button
                  type="button"
                  className="wb-btn-secondary"
                  disabled={saving}
                  onClick={() => {
                    setMode("list");
                    setError("");
                  }}
                >
                  取消
                </button>
                <button type="submit" className="wb-btn-primary" disabled={saving}>
                  {saving ? "保存中…" : draft.editingId ? "保存修改" : "创建定时任务"}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </dialog>
  );
}
