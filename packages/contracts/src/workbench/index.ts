import type { Budget, CostSummary, ModelCall, PriceSchedule } from "./billing.ts";
import { validateBilling } from "./billing.ts";
import type { ContextState } from "./context.ts";
import type { FormExecution } from "./form-execution.ts";
import type { FormControl, FormExpectation, FormPlan } from "./forms.ts";
import { parseFormFields } from "./forms.ts";
import type { ScheduledTask } from "./schedule.ts";
import { validateScheduledTask } from "./schedule.ts";
import { parseTaskContract, type TaskContract } from "./task.ts";
import type { ConversationAttachment } from "./workspace.ts";

export * from "./billing.ts";
export * from "./context.ts";
export * from "./form-execution.ts";
export * from "./forms.ts";
export * from "./reading.ts";
export * from "./schedule.ts";
export * from "./task.ts";
export * from "./workspace.ts";
// Product contracts, independent of Pi, Temporal, Electron and persistence.
export type RunStatus =
  | "queued"
  | "running"
  | "interrupting"
  | "suspended"
  | "completed"
  | "failed"
  | "stopped";
export type WaitReason =
  | "paused"
  | "input"
  | "approval"
  | "handoff"
  | "model_error"
  | "uncertain_action"
  | "no_progress"
  | "budget"
  | "context"
  | "session_lost";
export interface Entity {
  id: string;
  workspaceId: string;
}
export interface Profile extends Entity {
  name: string;
}
export interface BrowserSession extends Entity {
  profileId: string;
  url: string;
  title: string;
  state: "open" | "lost";
  instanceId: string | null;
  recovery: "none" | "reconnecting" | "retained" | "recreated";
  notice: string | null;
}
export interface Conversation extends Entity {
  sessionId: string;
  title: string;
  version: number;
  nextMessage: number;
  archived: boolean;
  activeStatus?: RunStatus;
  activeReason?: WaitReason | null;
}
export interface PendingInputQuestion {
  prompt: string;
  options?: string[];
  multiSelect?: boolean;
}
export interface Run extends Entity {
  formState?: FormExecution;
  task?: TaskContract;
  pendingInput?: PendingInputQuestion | null;
  modelRecovery?: {
    callId: string;
    consecutive: number;
    total: number;
    retryAt: number | null;
  };
  conversationId: string;
  sessionId: string;
  goal: string;
  status: RunStatus;
  reason: WaitReason | null;
  epoch: number;
  summary: string;
  error: string | null;
  steps: number;
  control: RunControl | "steer" | null;
  restoreCheckpoint: boolean;
}
export type RunControl = "stop" | "pause" | "resume" | "handoff";
export type BrowserControl = "idle" | "agent" | "paused" | "human" | "quarantined";
export interface ControlLease extends Entity {
  sessionId: string;
  profileId: string;
  runId: string | null;
  epoch: number;
  state: "idle" | "agent" | "revoking" | "human" | "quarantined";
}
export interface Message extends Entity {
  conversationId: string;
  runId: string;
  sequence: number;
  role: "user" | "assistant";
  text: string;
}
export interface Target {
  observationId: string;
  documentId: string;
  frameId: string;
  elementId: string;
}
export const AGENT_MAX_TABS_PER_SESSION = 5;
export function normalizeTabUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    if (parsed.pathname !== "/" && parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }
    return parsed.href;
  } catch {
    return raw.trim();
  }
}
export interface PageTab {
  id: string;
  title: string;
  url: string;
  active: boolean;
}
export type BrowserAction =
  | { type: "navigate"; url: string }
  | { type: "open_tab"; url: string }
  | { type: "switch_tab"; tabId: string }
  | { type: "close_tab"; tabId: string }
  | { type: "read_page"; offset: number; hash?: string; url?: string }
  | { type: "form_plan"; fields: FormExpectation[] }
  | { type: "verify_form" }
  | { type: "fill_section"; fields: string[] }
  | { type: "upload_file"; target: Target; fileId: string }
  | { type: "submit_application"; target: Target }
  | { type: "verify_application" }
  | { type: "select_option"; target: Target; text: string }
  | { type: "set_checked"; target: Target; checked: boolean }
  | { type: "wait" }
  | { type: "scroll"; direction: "up" | "down" }
  | { type: "chat_send"; turnId: string; text: string }
  | { type: "fill"; target: Target; text: string }
  | { type: "click"; target: Target }
  | { type: "extract"; target: Target };
export interface ActionBinding {
  receiptBaseline?: string;
  targetKey?: string;
  url: string;
  profileId: string;
  documentId: string;
  fingerprint: string;
  label: string;
  preview: string;
}
export interface PermissionDecision {
  level: "L0" | "L1" | "L2" | "L3";
  decision: "allow" | "confirm" | "manual";
  reason: string;
}
export interface ToolReceipt {
  actionId: string;
  state: "done" | "waiting";
  result: string;
  isError: boolean;
}
export interface ChatSnapshot {
  adapter?: "fixture" | "chatgpt";
  status?: "loading" | "ready" | "login_required" | "challenge" | "error" | "unavailable";
  previousThread?: string;
  thread: string;
  draft: string;
  busy: boolean;
  messages: { id: string; role: "user" | "assistant"; text: string; complete: boolean }[];
}
export interface ChatTurn {
  id: string;
  question: string;
  status: "pending" | "sending" | "sent" | "verified";
  actionId: string | null;
  baseline: string[];
  userId: string | null;
  replyId: string | null;
  reply: string;
  candidate: string;
  candidateAt: number;
  evidence: string[];
}
export interface ElementA11y {
  checked?: boolean | "mixed";
  expanded?: boolean;
  selected?: boolean;
  disabled?: boolean;
  pressed?: boolean | "mixed";
  invalid?: boolean;
  level?: number;
  sectionPath?: string[];
  ariaRef?: string;
}
export interface PageElement {
  name: string;
  role: string;
  href?: string;
  value: string | null;
  target: Target;
  control?: FormControl;
  a11y?: ElementA11y;
}
export interface PageState {
  id: string;
  url: string;
  title: string;
  text: string;
  elements: PageElement[];
  semanticTree?: string;
  formPlan?: FormPlan;
  formState?: FormExecution;
  task?: TaskContract;
  truncated?: boolean;
  chat?: ChatSnapshot | null;
  progress?: Progress;
  tabs?: PageTab[];
}
export interface Action extends Entity {
  parentId?: string;
  fieldKey?: string;
  runId: string;
  sessionId: string;
  toolCallId: string;
  epoch: number;
  request: BrowserAction;
  phase: "prepared" | "awaiting_approval" | "ready" | "dispatching" | "settled" | "cancelled";
  outcome: "succeeded" | "failed_no_effect" | "failed_with_effect" | "unknown" | null;
  result: string | null;
  binding: ActionBinding | null;
  permission: PermissionDecision | null;
  instructionSequence: number;
  continuation: unknown[] | null;
  replyPending: boolean;
}
export interface Approval extends Entity {
  actionId: string;
  digest: string;
  status: "pending" | "approved" | "denied" | "invalidated";
  expiresAt: string;
  actorId: string | null;
}
export interface Reconciliation extends Entity {
  actionId: string;
  conclusion: "unknown" | "occurred" | "not_occurred";
  evidence: string[];
  actorId: string | null;
  source: "system" | "human";
}
export interface Progress extends Entity {
  repetitions?: { key: string; result: string; count: number }[];
  blockedRepeats?: number;
  advice?: string;
  runId: string;
  thread: string | null;
  turns: ChatTurn[];
  observations: number;
  limit: number;
  fingerprint: string;
  unchanged: number;
  passive: number;
  lastAction: string;
  warning: string | null;
}
export interface Checkpoint extends Entity {
  runId: string;
  epoch: number;
  messages: unknown[];
}
export interface StoredCommand extends Entity {
  fingerprint: string;
  resultId: string;
}
export interface Outbox extends Entity {
  // Optional diagnostic provenance; old outbox rows remain readable.
  trace?: { traceId: string; spanId: string };
  runId: string;
  delivered: boolean;
}
export interface Event extends Entity {
  conversationId: string;
  version: number;
  type: string;
}
export interface Records {
  contexts: ContextState;
  budgets: Budget;
  modelCalls: ModelCall;
  profiles: Profile;
  sessions: BrowserSession;
  conversations: Conversation;
  runs: Run;
  leases: ControlLease;
  messages: Message;
  actions: Action;
  approvals: Approval;
  reconciliations: Reconciliation;
  progress: Progress;
  checkpoints: Checkpoint;
  commands: StoredCommand;
  outbox: Outbox;
  events: Event;
  scheduledTasks: ScheduledTask;
}
export interface ConversationView {
  contextState?: ContextState | null;
  attachments?: ConversationAttachment[];
  blockingConversation?: {
    id: string;
    title: string;
    state: ControlLease["state"];
  } | null;
  costs: CostSummary[];
  conversation: Conversation;
  browser: BrowserSession;
  profile: Profile;
  messages: Message[];
  runs: Run[];
  lease: ControlLease;
  actions: Action[];
  approvals: Approval[];
  reconciliations: Reconciliation[];
  progress: Progress[];
  allowedCommands: ("message" | RunControl)[];
}
export interface Execution {
  run: Run;
  session: BrowserSession;
  lease: ControlLease;
}
export interface CommandMeta {
  commandId: string;
  expectedVersion: number;
}

export class RuntimeError extends Error {
  readonly statusCode: number;
  constructor(code: string, statusCode = 409) {
    super(code);
    this.statusCode = statusCode;
  }
}
// Local admission evidence, never provider usage or proof of external billing.
export interface BudgetRefusal {
  reason: "request_limit" | "token_limit" | "cost_limit" | "budget_overrun";
  currency: PriceSchedule["currency"];
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  requiredMicros: number;
  limitMicros: number;
  availableMicros: number;
  settledMicros: number;
  reservedMicros: number;
  unknownMicros: number;
  requests: number;
  remainingRequests: number;
  unknownRequests: number;
  requestLimitReached: boolean;
  reservationExceedsAvailable: boolean;
  overrun: boolean;
}
export class BudgetAdmissionError extends RuntimeError {
  readonly admission: BudgetRefusal;
  constructor(admission: BudgetRefusal) {
    super("model_budget_exhausted");
    this.admission = admission;
  }
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new RuntimeError("invalid_object", 400);
  return value as Record<string, unknown>;
}
export function text(value: unknown, max = 8000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new RuntimeError("invalid_text", 400);
  return value;
}
export function uuid(value: unknown): string {
  const result = text(value, 36);
  if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(result))
    throw new RuntimeError("invalid_id", 400);
  return result;
}
export function parseMeta(value: unknown): CommandMeta {
  const input = record(value);
  if (!Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 0)
    throw new RuntimeError("invalid_version", 400);
  return { commandId: uuid(input.commandId), expectedVersion: Number(input.expectedVersion) };
}
export function parseAction(value: unknown): BrowserAction {
  const input = record(value);
  // Use the same durable navigation, origin check and recovery path as the
  // desktop address bar. URLSearchParams keeps the entire query in one field.
  if (input.type === "search") {
    const url = new URL("https://cn.bing.com/search");
    url.searchParams.set("q", text(input.query, 512).trim());
    return parseAction({ type: "navigate", url: url.href });
  }
  if (input.type === "navigate") {
    const url = new URL(text(input.url, 4096));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new RuntimeError("invalid_url", 400);
    return { type: "navigate", url: url.href };
  }
  if (input.type === "open_tab") {
    const url = new URL(text(input.url, 4096));
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new RuntimeError("invalid_url", 400);
    return { type: "open_tab", url: url.href };
  }
  if (input.type === "switch_tab") return { type: "switch_tab", tabId: text(input.tabId, 128).trim() };
  if (input.type === "close_tab") return { type: "close_tab", tabId: text(input.tabId, 128).trim() };
  if (input.type === "read_page") {
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || Number(offset) < 0)
      throw new RuntimeError("invalid_read_offset", 400);
    if (input.hash !== undefined && (typeof input.hash !== "string" || !/^[a-f0-9]{64}$/.test(input.hash)))
      throw new RuntimeError("invalid_read_hash", 400);
    let url: string | undefined;
    if (input.url !== undefined) {
      const target = parseAction({ type: "navigate", url: input.url });
      if (target.type === "navigate") url = target.url;
      if (Number(offset) !== 0) throw new RuntimeError("read_navigation_requires_zero_offset", 400);
    }
    return {
      type: "read_page",
      offset: Number(offset),
      ...(url ? { url } : {}),
      ...(input.hash === undefined ? {} : { hash: String(input.hash) }),
    };
  }
  if (input.type === "form_plan") return { type: "form_plan", fields: parseFormFields(input.fields) };
  if (input.type === "fill_section") {
    if (!Array.isArray(input.fields) || input.fields.length < 1 || input.fields.length > 8)
      throw new RuntimeError("invalid_form_section");
    const fields = input.fields.map((v) => text(v, 300));
    if (new Set(fields).size !== fields.length) throw new RuntimeError("duplicate_form_field");
    return { type: "fill_section", fields };
  }
  if (input.type === "verify_application") return { type: "verify_application" };
  if (input.type === "verify_form") return { type: "verify_form" };
  if (input.type === "wait") return { type: "wait" };
  if (input.type === "scroll" && (input.direction === "up" || input.direction === "down"))
    return { type: "scroll", direction: input.direction };
  if (input.type === "chat_send")
    return { type: "chat_send", turnId: uuid(input.turnId), text: text(input.text, 2000) };
  const raw = record(input.target);
  const target = {
    observationId: uuid(raw.observationId),
    documentId: uuid(raw.documentId),
    frameId: uuid(raw.frameId),
    elementId: text(raw.elementId, 128),
  };
  if (input.type === "upload_file") return { type: "upload_file", target, fileId: text(input.fileId, 100) };
  if (input.type === "submit_application") return { type: "submit_application", target };
  if (input.type === "select_option") return { type: "select_option", target, text: text(input.text, 300) };
  if (input.type === "set_checked" && typeof input.checked === "boolean")
    return { type: "set_checked", target, checked: input.checked };
  if (input.type === "fill") return { type: "fill", target, text: text(input.text) };
  if (input.type === "extract") return { type: "extract", target };
  if (input.type === "click") return { type: "click", target };
  throw new RuntimeError("unsupported_action", 400);
}

// Storage boundary validation. No caller can persist a mistyped phase/foreign ID.
export function validateRecord<K extends keyof Records>(table: K, value: Records[K]): void {
  const row = record(value);
  uuid(row.id);
  uuid(row.workspaceId);
  if (table === "budgets" || table === "modelCalls") validateBilling(table, value);
  if (table === "scheduledTasks") validateScheduledTask(value);
  const ids: Partial<Record<keyof Records, string[]>> = {
    sessions: ["profileId"],
    conversations: ["sessionId"],
    runs: ["conversationId", "sessionId"],
    leases: ["sessionId", "profileId"],
    messages: ["conversationId", "runId"],
    actions: ["runId", "sessionId"],
    approvals: ["actionId"],
    reconciliations: ["actionId"],
    progress: ["runId"],
    checkpoints: ["runId"],
    contexts: ["runId"],
    outbox: ["runId"],
    events: ["conversationId"],
  };
  for (const key of ids[table] ?? []) uuid(row[key]);
  const fields: Partial<Record<keyof Records, Record<string, readonly unknown[]>>> = {
    sessions: { state: ["open", "lost"], recovery: ["none", "reconnecting", "retained", "recreated"] },
    runs: {
      control: [null, "steer", "stop", "pause", "resume", "handoff"],
      status: ["queued", "running", "interrupting", "suspended", "completed", "failed", "stopped"],
      reason: [
        null,
        "paused",
        "input",
        "approval",
        "handoff",
        "model_error",
        "uncertain_action",
        "budget",
        "no_progress",
        "context",
        "session_lost",
      ],
    },
    leases: { state: ["idle", "agent", "revoking", "human", "quarantined"] },
    messages: { role: ["user", "assistant"] },
    actions: {
      phase: ["prepared", "awaiting_approval", "ready", "dispatching", "settled", "cancelled"],
      outcome: [null, "succeeded", "failed_no_effect", "failed_with_effect", "unknown"],
    },
    approvals: { status: ["pending", "approved", "denied", "invalidated"] },
    reconciliations: { conclusion: ["unknown", "occurred", "not_occurred"], source: ["system", "human"] },
  };
  for (const [key, allowed] of Object.entries<readonly unknown[]>(fields[table] ?? {}))
    if (!allowed.includes(row[key])) throw new RuntimeError(`invalid_${table}_${key}`, 400);
  const counters: Partial<Record<keyof Records, string[]>> = {
    conversations: ["version", "nextMessage"],
    runs: ["epoch", "steps"],
    leases: ["epoch"],
    messages: ["sequence"],
    checkpoints: ["epoch"],
    actions: ["epoch", "instructionSequence"],
    events: ["version"],
    progress: ["observations", "limit", "unchanged", "passive"],
  };
  for (const key of counters[table] ?? [])
    if (!Number.isSafeInteger(row[key]) || Number(row[key]) < 0)
      throw new RuntimeError(`invalid_${key}`, 400);
  if (table === "runs" && row.task !== undefined) parseTaskContract(row.task);
  if (table === "actions") {
    parseAction(row.request);
    if (row.parentId !== undefined) uuid(row.parentId);
    if (row.fieldKey !== undefined) text(row.fieldKey, 300);
    if (
      typeof row.replyPending !== "boolean" ||
      (row.continuation !== null && !Array.isArray(row.continuation))
    )
      throw new RuntimeError("invalid_action_continuation", 400);
    if (row.binding !== null) {
      const binding = record(row.binding);
      uuid(binding.profileId);
      for (const key of ["url", "documentId", "fingerprint", "label"]) text(binding[key]);
      if (typeof binding.preview !== "string") throw new RuntimeError("invalid_binding", 400);
    }
    if (row.permission !== null) {
      const p = record(row.permission);
      if (
        !["L0", "L1", "L2", "L3"].includes(String(p.level)) ||
        !["allow", "confirm", "manual"].includes(String(p.decision)) ||
        (p.level === "L3" && p.decision !== "manual")
      )
        throw new RuntimeError("invalid_permission", 400);
    }
  }
  if (table === "approvals") {
    text(row.digest);
    if (!Number.isFinite(Date.parse(String(row.expiresAt)))) throw new RuntimeError("invalid_expiry", 400);
  }
  if (table === "progress") {
    if (!Array.isArray(row.turns) || row.turns.length > 6)
      throw new RuntimeError("invalid_progress_turns", 400);
    if (row.thread !== null) text(row.thread);
    if (row.warning !== null) text(row.warning);
    const seen = new Set<string>();
    for (const value of row.turns) {
      const turn = record(value);
      const id = uuid(turn.id);
      if (seen.has(id)) throw new RuntimeError("duplicate_progress_turn", 400);
      seen.add(id);
      text(turn.question, 2000);
      if (!["pending", "sending", "sent", "verified"].includes(String(turn.status)))
        throw new RuntimeError("invalid_progress_status", 400);
      if (turn.actionId !== null) uuid(turn.actionId);
      if (!Number.isSafeInteger(turn.candidateAt) || Number(turn.candidateAt) < 0)
        throw new RuntimeError("invalid_progress_timestamp", 400);
      for (const key of ["baseline", "evidence"])
        if (!Array.isArray(turn[key]) || turn[key].some((v) => typeof v !== "string"))
          throw new RuntimeError("invalid_progress_evidence", 400);
      for (const key of ["reply", "candidate"])
        if (typeof turn[key] !== "string") throw new RuntimeError("invalid_progress_reply", 400);
      for (const key of ["userId", "replyId"]) if (turn[key] !== null) text(turn[key]);
      if (turn.status !== "pending" && !turn.actionId)
        throw new RuntimeError("progress_action_required", 400);
      if (
        turn.status === "verified" &&
        (!turn.userId ||
          !turn.replyId ||
          !turn.reply ||
          !Array.isArray(turn.evidence) ||
          turn.evidence.length !== 3)
      )
        throw new RuntimeError("progress_proof_required", 400);
    }
  }
  if ((table === "approvals" || table === "reconciliations") && row.actorId !== null) uuid(row.actorId);
  if (table === "leases" && row.runId !== null) uuid(row.runId);
  if (table === "checkpoints" && !Array.isArray(row.messages))
    throw new RuntimeError("invalid_checkpoint", 400);
  if (table === "contexts") {
    if (!["ready", "compacting"].includes(String(row.phase))) throw new RuntimeError("invalid_context_phase");
    if (row.summary !== null) {
      const summary = record(row.summary);
      uuid(summary.modelCallId);
      for (const key of ["version", "through"])
        if (!Number.isSafeInteger(summary[key]) || Number(summary[key]) < 1)
          throw new RuntimeError("invalid_context_summary");
      if (!/^[a-f0-9]{64}$/.test(String(summary.prefixHash))) throw new RuntimeError("invalid_context_hash");
      if (!Array.isArray(summary.findings) || summary.findings.length > 32)
        throw new RuntimeError("invalid_context_findings");
      for (const finding of summary.findings) {
        const item = record(finding);
        text(item.text, 800);
        if (!Array.isArray(item.sourceIds) || item.sourceIds.length > 20)
          throw new RuntimeError("invalid_context_sources");
        for (const id of item.sourceIds) uuid(id);
      }
      for (const key of ["openQuestions", "nextSteps"]) {
        if (!Array.isArray(summary[key]) || summary[key].length > 16)
          throw new RuntimeError("invalid_context_summary");
        for (const value of summary[key]) text(value, 500);
      }
      if (JSON.stringify(summary).length > 12000) throw new RuntimeError("context_summary_too_large");
    }
  }
  if (
    table === "reconciliations" &&
    (!Array.isArray(row.evidence) || row.evidence.some((e) => typeof e !== "string"))
  )
    throw new RuntimeError("invalid_evidence", 400);
  if (table === "conversations" && typeof row.archived !== "boolean")
    throw new RuntimeError("invalid_archived", 400);
  if (table === "runs" && typeof row.restoreCheckpoint !== "boolean")
    throw new RuntimeError("invalid_restore_checkpoint", 400);
  if (table === "runs" && row.pendingInput !== undefined && row.pendingInput !== null) {
    const pending = record(row.pendingInput);
    text(pending.prompt, 2000);
    if (pending.options !== undefined) {
      if (!Array.isArray(pending.options) || pending.options.length > 8)
        throw new RuntimeError("invalid_pending_input_options", 400);
      for (const option of pending.options) text(option, 200);
    }
    if (pending.multiSelect !== undefined && typeof pending.multiSelect !== "boolean")
      throw new RuntimeError("invalid_pending_input_multiselect", 400);
  }
  if (table === "runs" && row.modelRecovery !== undefined) {
    const recovery = record(row.modelRecovery);
    uuid(recovery.callId);
    for (const key of ["consecutive", "total"])
      if (!Number.isSafeInteger(recovery[key]) || Number(recovery[key]) < 0)
        throw new RuntimeError("invalid_model_recovery", 400);
    if (
      recovery.retryAt !== null &&
      (!Number.isSafeInteger(recovery.retryAt) || Number(recovery.retryAt) < 0)
    )
      throw new RuntimeError("invalid_model_retry_time", 400);
  }
  if (table === "sessions") {
    if (row.instanceId !== null) text(row.instanceId, 200);
    if (row.notice !== null) text(row.notice, 2000);
  }
  if (table === "outbox" && typeof row.delivered !== "boolean") throw new RuntimeError("invalid_outbox", 400);
}

export function parseQuestions(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 6)
    throw new RuntimeError("invalid_chat_plan", 400);
  return value.map((q) => text(q, 2000));
}

export function parseInputOptions(value: unknown): { options?: string[]; multiSelect?: boolean } {
  const input = record(value);
  let options: string[] | undefined;
  if (input.options !== undefined) {
    if (!Array.isArray(input.options)) throw new RuntimeError("invalid_input_options", 400);
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (const raw of input.options) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim().slice(0, 200);
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      cleaned.push(trimmed);
      if (cleaned.length >= 8) break;
    }
    if (cleaned.length >= 2) options = cleaned;
  }
  const multiSelect = input.multiSelect === true ? true : undefined;
  return {
    ...(options ? { options } : {}),
    ...(multiSelect ? { multiSelect } : {}),
  };
}
