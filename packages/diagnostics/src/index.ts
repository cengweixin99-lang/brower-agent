import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { appendTrace } from "./sink.mjs";

export { traceDirectory } from "./sink.mjs";

export interface Context {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  runId?: string;
  epoch?: number;
  actionId?: string;
  toolCallId?: string;
  modelCallId?: string;
  sessionId?: string;
  observationId?: string;
  documentId?: string;
  attempt?: number;
}
export interface TraceEvent extends Context {
  version: 1;
  time: string;
  processInstanceId: string;
  sequence: number;
  service: string;
  event: string;
  status: "started" | "ok" | "error" | "info";
  durationMs?: number;
  statusCode?: number;
  errorType?: string;
  errorCode?: string;
  frames?: string[];
  attributes?: Attributes;
}
export interface Attributes {
  count?: number;
  writeFailures?: number;
  resultNodes?: number;
  visibleResultNodes?: number;
  searchRequests?: number;
  failedSearchRequests?: number;
  responseStatus?: number;
  providerCategory?: string;
  networkCode?: string;
  failureStage?: string;
  streamReason?: string;
  observationWindows?: number;
  popups?: number;
  navigations?: number;
  remainingRequests?: number;
  estimatedInputTokens?: number;
  estimatedOutputTokens?: number;
  requiredMicros?: number;
  limitMicros?: number;
  availableMicros?: number;
  settledMicros?: number;
  reservedMicros?: number;
  unknownMicros?: number;
  requests?: number;
  unknownRequests?: number;
  systemBytes?: number;
  userBytes?: number;
  assistantBytes?: number;
  toolResultBytes?: number;
  messages?: number;
  workspaceMessages?: number;
  currency?: string;
  requestLimitReached?: boolean;
  reservationExceedsAvailable?: boolean;
  overrun?: boolean;
  pageReadable?: boolean;
  challenge?: boolean;
  sameOrigin?: boolean;
  searchPath?: boolean;
  urlQueryMatches?: boolean;
  fieldQueryMatches?: boolean;
  clickReturned?: boolean;
  firstEventMs?: number;
  firstOutputMs?: number;
  waitMs?: number;
  elements?: number;
  characters?: number;
  estimatedTokens?: number;
  inputLimit?: number;
  summaryVersion?: number;
  bytes?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  verified?: number;
  unchanged?: number;
  passive?: number;
  truncated?: boolean;
  busy?: boolean;
  isError?: boolean;
  warning?: boolean;
  retry?: boolean;
  outcome?: string;
  action?: string;
  decision?: string;
  level?: string;
  reason?: string;
}
// Only finite metrics and fixed vocabulary cross the logging boundary.
export function safeAttributes(input: Attributes): Attributes {
  const result: Record<string, number | boolean | string> = {};
  const numeric = new Set([
    "count",
    "writeFailures",
    "resultNodes",
    "visibleResultNodes",
    "searchRequests",
    "failedSearchRequests",
    "responseStatus",
    "observationWindows",
    "popups",
    "navigations",
    "remainingRequests",
    "estimatedInputTokens",
    "estimatedOutputTokens",
    "requiredMicros",
    "limitMicros",
    "availableMicros",
    "settledMicros",
    "reservedMicros",
    "unknownMicros",
    "requests",
    "unknownRequests",
    "systemBytes",
    "userBytes",
    "assistantBytes",
    "toolResultBytes",
    "messages",
    "workspaceMessages",
    "firstEventMs",
    "firstOutputMs",
    "waitMs",
    "elements",
    "characters",
    "estimatedTokens",
    "inputLimit",
    "summaryVersion",
    "bytes",
    "inputTokens",
    "outputTokens",
    "cacheRead",
    "cacheWrite",
    "verified",
    "unchanged",
    "passive",
  ]);
  const flags = new Set([
    "requestLimitReached",
    "reservationExceedsAvailable",
    "overrun",
    "truncated",
    "busy",
    "isError",
    "warning",
    "retry",
    "pageReadable",
    "challenge",
    "sameOrigin",
    "searchPath",
    "urlQueryMatches",
    "fieldQueryMatches",
    "clickReturned",
  ]);
  const values: Record<string, readonly string[]> = {
    failureStage: ["request", "response_stream", "stream_terminal"],
    streamReason: ["missing_finish_reason", "network_error", "content_filter", "sdk_error"],
    providerCategory: [
      "authentication",
      "permission",
      "invalid_request",
      "endpoint_or_model",
      "request_too_large",
      "rate_or_quota",
      "unavailable",
      "http_error",
      "network",
      "timeout",
      "unknown",
    ],
    networkCode: [
      "ECONNRESET",
      "ECONNREFUSED",
      "ENOTFOUND",
      "EAI_AGAIN",
      "ETIMEDOUT",
      "EPIPE",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
      "UND_ERR_SOCKET",
      "ERR_TLS_CERT_ALTNAME_INVALID",
      "CERT_HAS_EXPIRED",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    ],
    currency: ["USD", "CNY", "TEST", "TOKENS"],
    outcome: [
      "queued",
      "running",
      "interrupting",
      "suspended",
      "completed",
      "failed",
      "stopped",
      "succeeded",
      "failed_no_effect",
      "failed_with_effect",
      "unknown",
      "waiting",
      "done",
      "cancelled",
      "prepared",
      "ready",
      "dispatching",
      "settled",
      "awaiting_approval",
      "retained",
      "recreated",
      "reconnecting",
      "none",
      "open",
      "lost",
    ],
    action: [
      "navigate",
      "open_tab",
      "switch_tab",
      "close_tab",
      "click",
      "fill",
      "fill_section",
      "form_plan",
      "verify_form",
      "select_option",
      "set_checked",
      "upload_file",
      "submit_application",
      "verify_application",
      "extract",
      "wait",
      "scroll",
      "chat_send",
      "finish_task",
      "calculate",
      "chat_plan",
      "request_input",
      "request_handoff",
      "browser_action",
      "read_page",
      "inspect_page",
      "capture_screenshot",
      "read_saved_source",
      "search_saved_sources",
      "write_workspace_file",
      "list_workspace_files",
      "read_workspace_file",
    ],
    decision: ["allow", "confirm", "manual"],
    level: ["L0", "L1", "L2", "L3"],
    reason: [
      "paused",
      "input",
      "approval",
      "handoff",
      "model_error",
      "uncertain_action",
      "budget",
      "context",
      "session_lost",
      "first_event",
      "idle",
      "total",
      "cancelled",
      "provider_error",
      "usage_missing",
      "provider_interrupted",
      "stream_or_receipt_interrupted",
      "search_page_unreadable",
      "search_challenge",
      "search_origin_changed",
      "search_path_mismatch",
      "search_query_mismatch",
      "search_field_mismatch",
      "search_results_missing",
      "search_results_hidden",
      "search_evidence_unconfirmed",
      "multiple_tools",
      "final_request_reserved",
      "request_limit",
      "token_limit",
      "cost_limit",
      "budget_overrun",
      "invalid_url",
      "non_https_scheme",
      "port_blocked",
      "ip_literal_private",
      "dns_empty",
      "private_ip",
      "origin_not_in_allowlist",
    ],
  };
  for (const [key, value] of Object.entries(input)) {
    if (
      numeric.has(key) &&
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 0 &&
      (key !== "responseStatus" || (Number.isInteger(value) && value >= 100 && value <= 599))
    )
      result[key] = value;
    else if (flags.has(key) && typeof value === "boolean") result[key] = value;
    else if (typeof value === "string" && values[key]?.includes(value)) result[key] = value;
  }
  return result;
}
export function toolReference(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}
const storage = new AsyncLocalStorage<Context>();
export function validId(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
    ? value
    : undefined;
}
export function correlation(value: unknown): Partial<Context> {
  if (!value || typeof value !== "object") return {};
  const input = value as Record<string, unknown>;
  const fields: Partial<Context> = {};
  for (const key of [
    "runId",
    "actionId",
    "modelCallId",
    "sessionId",
    "observationId",
    "documentId",
  ] as const) {
    const id = validId(input[key]);
    if (id) fields[key] = id;
  }
  if (typeof input.toolCallId === "string" && input.toolCallId.length <= 200)
    fields.toolCallId = toolReference(input.toolCallId);
  if (typeof input.epoch === "number" && Number.isSafeInteger(input.epoch) && input.epoch >= 0)
    fields.epoch = input.epoch;
  return fields;
}
export function context(): Context | undefined {
  return storage.getStore();
}
export function inContext<T>(value: Context, work: () => T): T {
  return storage.run(value, work);
}
export function newContext(parent?: Partial<Context>): Context {
  return {
    ...parent,
    traceId: parent?.traceId ?? randomUUID(),
    ...(parent?.spanId ? { parentSpanId: parent.spanId } : {}),
    spanId: randomUUID(),
  };
}
export function errorFields(error: unknown): Pick<TraceEvent, "errorType" | "errorCode" | "frames"> {
  if (!(error instanceof Error)) return { errorType: "UnknownError" };
  const known = new Set(["Error", "TypeError", "RangeError", "AbortError", "TimeoutError", "RuntimeError"]);
  // Never persist arbitrary messages: provider/browser errors can contain prompts, URLs and credentials.
  const codes = new Set([
    "execution_revoked",
    "session_lost",
    "origin_not_authorized",
    "authorization_invalidated",
    "page_observation_unstable",
    "browser_operation_failed",
    "uncertain_action",
    "model_budget_exhausted",
    "model_failed",
    "completion_unverified",
    "context_handoff",
    "context_paused",
    "progress_handoff",
    "model_stream_error",
    "model_stream_provider_error",
    "model_stream_incomplete",
    "model_stream_receipt_failed",
    "model_cancelled",
    "model_timeout:first_event",
    "model_timeout:idle",
    "model_timeout:total",
    "observation_changed",
    "observation_unavailable",
    "stale_target",
    "stale_observation",
    "target_missing",
    "search_results_unverified",
    "submission_receipt_missing",
    "search_target_not_actionable",
    "form_not_permitted",
    "browser_reconnecting",
    "desktop_page_missing",
    "browser_connection_unavailable",
    "missing_lease",
    "version_conflict",
    "command_conflict",
  ]);
  const infrastructure = new Set([
    "23505",
    "23503",
    "23514",
    "25P03",
    "40001",
    "40P01",
    "55P03",
    "57014",
    "53300",
    "57P01",
    "08006",
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "EPIPE",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_SOCKET",
  ]);
  const cause = error.cause instanceof Error ? error.cause : undefined;
  const code = "code" in error ? error.code : cause && "code" in cause ? cause.code : undefined;
  const prefix = error.message.split(":", 1)[0] ?? "";
  const errorCode = codes.has(error.message)
    ? error.message
    : codes.has(prefix)
      ? prefix
      : typeof code === "string" && (infrastructure.has(code) || codes.has(code))
        ? code
        : undefined;
  // Remove the entire (possibly multiline) message before extracting real stack locations.
  const heading = `${error.name}: ${error.message}`;
  const stack = error.stack?.startsWith(heading) ? error.stack.slice(heading.length) : "";
  return {
    errorType: known.has(error.name) ? error.name : "Error",
    ...(errorCode ? { errorCode } : {}),
    frames: stack
      .split("\n")
      .flatMap((line) => {
        const match = /\/([a-zA-Z0-9_.-]+\.(?:ts|js|mjs)):(\d+):(\d+)/.exec(line);
        return match ? [`${match[1]}:${match[2]}:${match[3]}`] : [];
      })
      .slice(0, 8),
  };
}
export function emit(
  service: string,
  event: string,
  status: TraceEvent["status"],
  fields: Partial<
    Pick<TraceEvent, "durationMs" | "statusCode" | "errorType" | "errorCode" | "frames" | "attributes">
  > = {},
  scope = context(),
): void {
  if (process.env.PBA_TRACE_ENABLED === "false" || !scope) return;
  try {
    const entry = {
      ...scope,
      ...fields,
      ...(fields.attributes ? { attributes: safeAttributes(fields.attributes) } : {}),
      service,
      event,
      status,
    };
    appendTrace(service, entry);
  } catch {
    /* Sanitization must not affect execution either. */
  }
}
export async function span<T>(
  service: string,
  event: string,
  fields: Partial<Context>,
  work: () => Promise<T>,
): Promise<T> {
  return inContext(newContext({ ...context(), ...fields }), async () => {
    const start = performance.now();
    emit(service, event, "started");
    try {
      const result = await work();
      emit(service, event, "ok", { durationMs: Math.round(performance.now() - start) });
      return result;
    } catch (error) {
      emit(service, event, "error", {
        durationMs: Math.round(performance.now() - start),
        ...errorFields(error),
      });
      throw error;
    }
  });
}
export function traceHeaders(): Record<string, string> {
  const value = context();
  if (!value) return {};
  const headers: Record<string, string> = {
    "x-pba-trace-id": value.traceId,
    "x-pba-parent-span-id": value.spanId,
  };
  for (const [key, header] of Object.entries({
    runId: "run",
    sessionId: "session",
    modelCallId: "model-call",
    observationId: "observation",
    documentId: "document",
    actionId: "action",
  }) as [keyof Context, string][]) {
    if (validId(value[key])) headers[`x-pba-${header}-id`] = String(value[key]);
  }
  if (value.epoch !== undefined) headers["x-pba-epoch"] = String(value.epoch);
  return headers;
}
