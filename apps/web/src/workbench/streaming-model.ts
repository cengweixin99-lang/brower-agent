import type { PreviewMessage } from "@pba/contracts/preview";
import type { Action, ConversationView, RunStatus } from "@pba/contracts/workbench";

export interface ReplyBubble {
  key: string;
  runId: string;
  role: "user" | "assistant";
  text: string;
  label: string;
  temporary: boolean;
  kind?: "text" | "final" | "persisted";
  streamState?: "streaming" | "ended";
  sequence?: number;
}

export type LiveToolTone = "calling" | "thinking" | "approval" | "recovering" | "paused" | "error" | "done";

export interface LiveToolSummary {
  tone: LiveToolTone;
  animated: boolean;
  headline: string;
  toolName?: string;
  counter?: string;
  activeKey: string;
}

export interface StageResultItem {
  key: string;
  round: number;
  text: string;
  streaming: boolean;
}

export interface RoutineNote {
  key: string;
  text: string;
  streaming: boolean;
}

export interface StageNarrationState {
  milestones: StageResultItem[];
  latestRoutineNote: RoutineNote | null;
}

export interface TurnSegment {
  key: string;
  runId: string;
  userSequence: number | null;
  userBubble: ReplyBubble | null;
  assistantBubbles: ReplyBubble[];
  isLatestForRun: boolean;
}

export type LoginMode = "qr" | "password";

export interface VerifiedLoginRecord {
  id: string;
  runId: string;
  host: string;
  title: string;
  mode: LoginMode;
  verifiedAt: number;
  afterStepCount: number;
}

export type InterleavedBlock<TStep> =
  | { kind: "narration"; key: string; text: string; streaming: boolean }
  | { kind: "tool"; key: string; step: TStep; index: number }
  | { kind: "login"; key: string; record: VerifiedLoginRecord };

export function isRunActiveStatus(status?: RunStatus): boolean {
  return status === "queued" || status === "running" || status === "interrupting" || status === "suspended";
}

export function shouldCollapseRunProcess(params: {
  isActive: boolean;
  hasProcessBlocks: boolean;
  hasFinalReply: boolean;
}): boolean {
  return !params.isActive && params.hasProcessBlocks && params.hasFinalReply;
}

const MILESTONE_PREFIX_RE =
  /^(?:\*\*)?\[(?:阶段结果|阶段小结|阶段结论|里程碑|Stage(?:\s+Result)?|Milestone)\](?:\*\*)?\s*[:：]?\s*/i;
const PARTIAL_MILESTONE_PREFIX_RE =
  /^(?:\*\*)?\[(?:阶(?:段(?:结(?:果|论)|小(?:结)?)?)?|里(?:程(?:碑)?)?|S(?:t(?:a(?:g(?:e(?:\s+(?:R(?:e(?:s(?:u(?:l(?:t)?)?)?)?)?)?)?)?)?)?)?|M(?:i(?:l(?:e(?:s(?:t(?:o(?:n(?:e)?)?)?)?)?)?)?)?)?\]?(?:\*\*)?$/i;

export function stripMilestonePrefix(raw: string): string {
  return raw.trim().replace(MILESTONE_PREFIX_RE, "").trim();
}

export function classifyStageNarrations(
  narrations: readonly {
    key: string;
    text: string;
    streamState?: "streaming" | "ended";
    temporary?: boolean;
  }[],
  isRunLive: boolean,
): StageNarrationState {
  const milestones: StageResultItem[] = [];
  let latestRoutineNote: RoutineNote | null = null;
  for (const item of narrations) {
    const trimmed = item.text.trim();
    if (!trimmed) continue;
    const streaming = Boolean(
      isRunLive && (item.streamState ? item.streamState === "streaming" : item.temporary),
    );
    if (MILESTONE_PREFIX_RE.test(trimmed)) {
      const body = trimmed.replace(MILESTONE_PREFIX_RE, "").trim();
      if (body) {
        milestones.push({
          key: item.key,
          round: milestones.length + 1,
          text: body,
          streaming,
        });
      }
      continue;
    }
    if (streaming && PARTIAL_MILESTONE_PREFIX_RE.test(trimmed)) {
      continue;
    }
    latestRoutineNote = {
      key: item.key,
      text: trimmed.replace(/\s+/g, " "),
      streaming,
    };
  }
  return { milestones, latestRoutineNote };
}

export function buildStageResults(
  narrations: readonly {
    key: string;
    text: string;
    streamState?: "streaming" | "ended";
    temporary?: boolean;
  }[],
  isRunLive: boolean,
): StageResultItem[] {
  return classifyStageNarrations(narrations, isRunLive).milestones;
}

export function summarizeLiveToolState(params: {
  steps: readonly {
    key: string;
    tool: string;
    label: string;
    chunks: number;
    status: "running" | "done" | "approval" | "unknown" | "failed";
  }[];
  runStatus?: RunStatus;
  runReason?: string | null;
  recovering?: boolean;
  recoveryAttempt?: number;
  offline?: boolean;
  generatingFinal?: boolean;
  liveNote?: RoutineNote | null;
}): LiveToolSummary {
  const total = params.steps.length;
  const doneCount = params.steps.filter((step) => step.status === "done").length;
  const runningStep = params.steps.findLast((step) => step.status === "running");
  const approvalStep = params.steps.findLast((step) => step.status === "approval");
  const latestStep = runningStep ?? approvalStep ?? params.steps.at(-1);
  const stepLabel = (step: { label: string; chunks: number }) =>
    step.chunks > 1 ? `${step.label}（${step.chunks} 段）` : step.label;
  const isLive =
    params.runStatus === "running" || params.runStatus === "interrupting" || params.runStatus === "queued";

  if (params.offline && isLive) {
    return {
      tone: "recovering",
      animated: true,
      headline: "实时连接恢复中…",
      ...(total > 0 ? { counter: `${doneCount}/${total} 步` } : {}),
      activeKey: "offline",
    };
  }
  if (params.recovering && isLive) {
    const attempt = params.recoveryAttempt ?? 1;
    return {
      tone: "recovering",
      animated: true,
      headline: `网络抖动，正在自动恢复（第 ${attempt}/2 次）…`,
      ...(total > 0 ? { counter: `${doneCount}/${total} 步` } : {}),
      activeKey: `recovering:${attempt}`,
    };
  }
  if (params.runStatus === "queued") {
    return {
      tone: "thinking",
      animated: true,
      headline: "已进入队列，等待分配浏览器工作区…",
      activeKey: "queued",
    };
  }
  if (approvalStep) {
    return {
      tone: "approval",
      animated: false,
      headline: `等待确认：${stepLabel(approvalStep)}`,
      toolName: approvalStep.tool,
      counter: `第 ${total} 步`,
      activeKey: `approval:${approvalStep.key}`,
    };
  }
  if (params.runStatus === "suspended") {
    const headline =
      params.runReason === "handoff"
        ? "等待人工登录或验证…"
        : params.runReason === "approval"
          ? "等待操作审批…"
          : params.runReason === "input"
            ? "等待你的补充确认…"
            : "已暂停执行";
    return {
      tone: "paused",
      animated: false,
      headline,
      ...(total > 0 ? { counter: `已完成 ${doneCount} 步` } : {}),
      activeKey: `suspended:${params.runReason ?? "paused"}`,
    };
  }
  if (runningStep) {
    return {
      tone: "calling",
      animated: true,
      headline: `正在${stepLabel(runningStep)}`,
      toolName: runningStep.tool,
      counter: `第 ${total} 步`,
      activeKey: `running:${runningStep.key}:${runningStep.chunks}`,
    };
  }
  if (params.generatingFinal && isLive) {
    return {
      tone: "thinking",
      animated: true,
      headline: total > 0 ? `已完成 ${doneCount} 步工具调用，正在输出最终结果…` : "正在输出最终结果…",
      ...(total > 0 ? { counter: `${doneCount} 步` } : {}),
      activeKey: `final:${doneCount}`,
    };
  }
  if (isLive && params.liveNote && (params.liveNote.streaming || total === 0)) {
    return {
      tone: "thinking",
      animated: true,
      headline: params.liveNote.text,
      ...(total > 0 ? { counter: `${doneCount} 步` } : {}),
      activeKey: `note:${params.liveNote.key}`,
    };
  }
  if (isLive && latestStep) {
    if (latestStep.status === "failed" || latestStep.status === "unknown") {
      return {
        tone: "thinking",
        animated: true,
        headline: `${stepLabel(latestStep)} 未生效，正在调整下一步…`,
        toolName: latestStep.tool,
        counter: `${doneCount}/${total} 步`,
        activeKey: `retry:${latestStep.key}`,
      };
    }
    return {
      tone: "thinking",
      animated: true,
      headline: `已完成${stepLabel(latestStep)}，正在分析下一步…`,
      toolName: latestStep.tool,
      counter: `${doneCount} 步`,
      activeKey: `done:${latestStep.key}:${latestStep.chunks}`,
    };
  }
  if (isLive) {
    return {
      tone: "thinking",
      animated: true,
      headline: "正在观察网页并规划下一步…",
      activeKey: "boot",
    };
  }
  return {
    tone: latestStep?.status === "failed" || latestStep?.status === "unknown" ? "error" : "done",
    animated: false,
    headline: total > 0 ? `已执行 ${total} 步工具调用` : "执行已结束",
    ...(total > 0 ? { counter: `${doneCount}/${total} 步` } : {}),
    activeKey: `settled:${total}`,
  };
}

export function upsertVerifiedLogin(
  records: readonly VerifiedLoginRecord[],
  next: VerifiedLoginRecord,
): VerifiedLoginRecord[] {
  const existingIndex = records.findIndex(
    (item) =>
      item.id === next.id ||
      (item.runId === next.runId && item.host === next.host && item.afterStepCount === next.afterStepCount),
  );
  const updated =
    existingIndex >= 0
      ? records.map((item, idx) => (idx === existingIndex ? next : item))
      : [...records, next];
  return updated.sort((a, b) => a.afterStepCount - b.afterStepCount || a.verifiedAt - b.verifiedAt);
}

/**
 * Interleave intermediate model narration previews, tool-call steps, and
 * verified login receipts in chronological order inside a single Agent turn.
 *
 * Each narration preview records `afterStepCount` when it first arrives on the
 * live stream. When `afterStepCount` is unknown (e.g. replayed after refresh)
 * or bunched due to polling lag / reconnect replay, narrations are spread
 * monotonically across turns so they never pile up at the end.
 */
export function interleaveRunBlocks<TStep extends { key: string }>(
  narrations: { key: string; text: string; streaming: boolean; afterStepCount?: number }[],
  steps: TStep[],
  logins: readonly VerifiedLoginRecord[] = [],
): InterleavedBlock<TStep>[] {
  const blocks: InterleavedBlock<TStep>[] = [];
  const narrationBuckets = new Map<number, { key: string; text: string; streaming: boolean }[]>();
  const loginBuckets = new Map<number, VerifiedLoginRecord[]>();
  const clampSlot = (raw: number) => Math.max(0, Math.min(steps.length, raw));

  const allBunchedAtEnd =
    narrations.length > 1 &&
    steps.length > 0 &&
    narrations.every((item) => item.afterStepCount !== undefined && item.afterStepCount >= steps.length);

  let lastSlot = -1;
  narrations.forEach((item, idx) => {
    let slot: number;
    if (allBunchedAtEnd || item.afterStepCount === undefined) {
      slot = clampSlot(Math.max(idx, lastSlot + 1));
    } else {
      const rawSlot = clampSlot(item.afterStepCount);
      slot =
        lastSlot >= 0 && rawSlot <= lastSlot && lastSlot < steps.length ? clampSlot(lastSlot + 1) : rawSlot;
    }
    lastSlot = slot;
    const list = narrationBuckets.get(slot) ?? [];
    list.push({ key: item.key, text: item.text, streaming: item.streaming });
    narrationBuckets.set(slot, list);
  });

  for (const record of logins) {
    const slot = clampSlot(record.afterStepCount);
    const list = loginBuckets.get(slot) ?? [];
    list.push(record);
    loginBuckets.set(slot, list);
  }

  const pushSlot = (slot: number) => {
    for (const record of loginBuckets.get(slot) ?? []) {
      blocks.push({ kind: "login", key: `verified-login:${record.id}`, record });
    }
    for (const item of narrationBuckets.get(slot) ?? []) {
      blocks.push({ kind: "narration", ...item });
    }
  };

  for (let i = 0; i < steps.length; i++) {
    pushSlot(i);
    const step = steps[i];
    if (step) blocks.push({ kind: "tool", key: step.key, step, index: i + 1 });
  }
  pushSlot(steps.length);
  return blocks;
}
export function segmentReplyTurns(bubbles: readonly ReplyBubble[]): TurnSegment[] {
  const segments: TurnSegment[] = [];
  for (const bubble of bubbles) {
    if (bubble.role === "user") {
      segments.push({
        key: bubble.key,
        runId: bubble.runId,
        userSequence: bubble.sequence ?? null,
        userBubble: bubble,
        assistantBubbles: [],
        isLatestForRun: false,
      });
      continue;
    }
    const existing = segments.findLast((seg) => seg.runId === bubble.runId);
    if (existing) {
      existing.assistantBubbles.push(bubble);
    } else {
      segments.push({
        key: `orphan:${bubble.runId}:${bubble.key}`,
        runId: bubble.runId,
        userSequence: null,
        userBubble: null,
        assistantBubbles: [bubble],
        isLatestForRun: false,
      });
    }
  }
  const latestByRun = new Map<string, number>();
  segments.forEach((seg, index) => {
    latestByRun.set(seg.runId, index);
  });
  for (const index of latestByRun.values()) {
    const seg = segments[index];
    if (seg) seg.isLatestForRun = true;
  }
  return segments;
}

export function partitionRunActionsBySegment(
  actions: readonly Action[],
  runId: string,
  userSequences: readonly (number | null)[],
): Map<number, Action[]> {
  const buckets = new Map<number, Action[]>();
  const runActions = actions.filter((action) => action.runId === runId && !action.parentId);
  if (userSequences.length <= 1) {
    buckets.set(0, runActions);
    return buckets;
  }
  for (const action of runActions) {
    let targetIndex = userSequences.indexOf(action.instructionSequence);
    if (targetIndex < 0) {
      for (let i = userSequences.length - 1; i >= 0; i--) {
        const seq = userSequences[i];
        if (seq !== null && seq !== undefined && seq <= action.instructionSequence) {
          targetIndex = i;
          break;
        }
      }
    }
    if (targetIndex < 0) targetIndex = 0;
    const list = buckets.get(targetIndex) ?? [];
    list.push(action);
    buckets.set(targetIndex, list);
  }
  return buckets;
}

export function replyTimeline(
  view: Pick<ConversationView, "messages" | "runs">,
  previews: PreviewMessage[],
  offline: boolean,
): ReplyBubble[] {
  const result: ReplyBubble[] = [];
  const inserted = new Set<string>();
  function append(runId: string) {
    if (inserted.has(runId)) return;
    inserted.add(runId);
    const run = view.runs.find((r) => r.id === runId);
    if (!run) return;
    const parts = previews.filter((p) => p.runId === runId && p.epoch <= run.epoch);
    const final = parts.findLast((p) => p.epoch === run.epoch && p.kind === "final");
    for (const part of parts) {
      const confirmed =
        run.status === "completed" &&
        part === final &&
        run.summary.startsWith(part.text) &&
        view.messages.some((m) => m.runId === runId && m.role === "assistant" && m.text === run.summary);
      const current = run.status === "running" && part.epoch === run.epoch;
      result.push({
        key: `${runId}/${part.epoch}/${part.messageId}`,
        runId,
        role: "assistant",
        text: confirmed ? run.summary : part.text,
        temporary: !confirmed,
        kind: confirmed ? "persisted" : part.kind,
        streamState: confirmed ? "ended" : part.state,
        label: confirmed
          ? ""
          : `${part.kind === "final" ? "报告草稿" : "执行过程"} · ${
              current
                ? offline
                  ? "连接恢复中"
                  : part.state === "streaming"
                    ? "生成中"
                    : "本段已生成"
                : run.status === "suspended"
                  ? "已暂停"
                  : run.status === "stopped"
                    ? "已停止"
                    : "已结束"
            } · 未确认完成`,
      });
    }
  }
  for (const [index, message] of view.messages.entries()) {
    const run = view.runs.find((r) => r.id === message.runId);
    const final = previews.findLast(
      (p) => p.runId === run?.id && p.epoch === run.epoch && p.kind === "final",
    );
    const promoted =
      message.role === "assistant" &&
      run?.status === "completed" &&
      message.text === run.summary &&
      final &&
      message.text.startsWith(final.text);
    if (promoted) append(message.runId);
    else
      result.push({
        key: message.id,
        runId: message.runId,
        role: message.role,
        text: message.text,
        label: "",
        temporary: false,
        kind: "persisted",
        streamState: "ended",
        sequence: message.sequence,
      });
    if (!view.messages.slice(index + 1).some((m) => m.runId === message.runId)) append(message.runId);
  }
  return result;
}
