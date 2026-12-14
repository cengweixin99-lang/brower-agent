import type { AssistantMessage } from "@earendil-works/pi-ai";

// One vocabulary for transport, stream diagnostics and user-facing handoff.
// Classification uses HTTP metadata / structured runtime codes, never provider prose.
export const providerCategories = [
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
] as const;
export type ProviderCategory = (typeof providerCategories)[number];
const localCodes = [
  "model_cancelled",
  "model_timeout:first_event",
  "model_timeout:idle",
  "model_timeout:total",
  "model_stream_error",
  "model_stream_incomplete",
  "model_stream_receipt_failed",
] as const;
export type ModelErrorCode = (typeof localCodes)[number] | `model_stream_provider_error:${ProviderCategory}`;
const networkCodes = [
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
] as const;
export interface ModelFailure {
  code: ModelErrorCode;
  providerCategory?: ProviderCategory;
  responseStatus?: number;
  networkCode?: (typeof networkCodes)[number];
  failureStage?: "request" | "response_stream" | "stream_terminal";
  streamReason?: "missing_finish_reason" | "network_error" | "content_filter" | "sdk_error";
  retryAfterMs?: number;
}
export class ModelStreamFailure extends Error {
  readonly detail: ModelFailure;
  constructor(detail: ModelFailure) {
    super(detail.code);
    this.detail = detail;
  }
}
// Exact SDK constants only: never retain or classify arbitrary provider prose.
export function sdkFailure(message: AssistantMessage, base: ModelFailure): ModelFailure {
  if (base.code === "model_cancelled" || (base.responseStatus ?? 0) >= 300 || base.networkCode) return base;
  if (message.errorMessage === "Stream ended without finish_reason")
    return {
      ...base,
      code: "model_stream_incomplete",
      failureStage: "stream_terminal",
      streamReason: "missing_finish_reason",
    };
  const reason = message.rawStopReason;
  return {
    ...base,
    failureStage: "response_stream",
    streamReason: reason === "network_error" || reason === "content_filter" ? reason : "sdk_error",
  };
}
export function retryableModelFailure(failure: ModelFailure): boolean {
  if (failure.streamReason === "content_filter") return false;
  if (failure.networkCode?.includes("CERT") || failure.networkCode === "UNABLE_TO_VERIFY_LEAF_SIGNATURE")
    return false;
  return (
    failure.code.startsWith("model_timeout:") ||
    failure.code === "model_stream_incomplete" ||
    failure.code === "model_stream_error" ||
    ["network", "timeout", "unavailable", "rate_or_quota"].includes(failure.providerCategory ?? "") ||
    (failure.responseStatus === 200 && failure.streamReason === "sdk_error") ||
    failure.streamReason === "network_error"
  );
}
export function retryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms >= 0 ? Math.ceil(Math.min(ms, 86400000)) : undefined;
}
export function httpStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}
export function providerFailure(evidence: {
  responseStatus?: number;
  cause?: unknown;
  cancelled?: boolean;
}): ModelFailure {
  if (evidence.cancelled) return { code: "model_cancelled" };
  const status = httpStatus(evidence.responseStatus);
  let networkCode: ModelFailure["networkCode"];
  let timeout = false;
  let cause = evidence.cause;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 5 && cause && typeof cause === "object" && !seen.has(cause); depth++) {
    seen.add(cause);
    try {
      const fields = cause as { code?: unknown; name?: unknown; cause?: unknown };
      networkCode ??= networkCodes.find((code) => code === fields.code);
      timeout ||= fields.name === "TimeoutError" || fields.name === "APIConnectionTimeoutError";
      cause = fields.cause;
    } catch {
      break; // Malformed/throwing accessors cannot break failure handling.
    }
  }
  const category: ProviderCategory =
    status === 401
      ? "authentication"
      : status === 403
        ? "permission"
        : status === 400 || status === 422
          ? "invalid_request"
          : status === 404
            ? "endpoint_or_model"
            : status === 413
              ? "request_too_large"
              : status === 429
                ? "rate_or_quota"
                : status === 408 || status === 504
                  ? "timeout"
                  : status !== undefined && status >= 500
                    ? "unavailable"
                    : status !== undefined && status >= 300
                      ? "http_error"
                      : timeout || networkCode?.includes("TIMEOUT") || networkCode === "ETIMEDOUT"
                        ? "timeout"
                        : networkCode
                          ? "network"
                          : "unknown";
  return {
    code: `model_stream_provider_error:${category}`,
    providerCategory: category,
    ...(status === undefined ? {} : { responseStatus: status }),
    ...(networkCode === undefined ? {} : { networkCode }),
  };
}
export function modelFailureFromCode(value: unknown): ModelFailure | undefined {
  const local = localCodes.find((code) => code === value);
  if (local) return { code: local };
  const category = providerCategories.find((item) => value === `model_stream_provider_error:${item}`);
  if (category) return { code: `model_stream_provider_error:${category}`, providerCategory: category };
  // Legacy safe code: no retroactive claims about HTTP status or cause.
  if (value === "model_stream_provider_error") return providerFailure({});
  return undefined;
}

// Transport-only metadata: no raw exception, response body/headers or request is retained.
// The safe code survives Pi copies; numeric metadata is consumed before those copies.
const failures = new WeakMap<AssistantMessage, ModelFailure>();
export function failureMessage(
  model: Pick<AssistantMessage, "api" | "provider"> & ({ id: string } | { model: string }),
  failure: ModelFailure,
): AssistantMessage {
  const message: AssistantMessage = {
    role: "assistant",
    timestamp: Date.now(),
    stopReason: failure.code === "model_cancelled" ? "aborted" : "error",
    errorMessage: failure.code,
    content: [],
    // Placeholder only; the meter keeps all error outcomes usage-unknown.
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    api: model.api,
    provider: model.provider,
    model: "id" in model ? model.id : model.model,
  };
  failures.set(message, { ...failure });
  return message;
}
export function streamFailure(message: AssistantMessage): ModelFailure {
  if (message.stopReason === "aborted") return { code: "model_cancelled" };
  return failures.get(message) ?? modelFailureFromCode(message.errorMessage) ?? providerFailure({});
}
export function modelFailureNotice(failure: ModelFailure): string {
  const provider: Record<ProviderCategory, string> = {
    authentication: "模型服务返回鉴权失败，请检查服务端配置的凭据是否有效。不要在聊天中发送密钥。",
    permission: "模型服务拒绝访问，请检查账号或模型访问权限；不能仅凭此判断为余额不足。",
    invalid_request: "模型服务拒绝了请求格式或参数，需要检查模型与接口配置。",
    endpoint_or_model: "模型服务返回资源未找到，请检查接口地址和模型标识；也可能涉及访问权限。",
    request_too_large: "模型服务拒绝了过大的请求；这与本地预算准入不同。",
    rate_or_quota: "模型服务返回限流或配额限制；仅凭 HTTP 429 无法区分速率限制和余额不足。",
    unavailable: "模型服务返回服务端错误，当前无法正常完成响应。",
    http_error: "模型服务返回非成功 HTTP 状态，具体原因尚未确定。",
    network: "模型请求发生网络连接错误，无法确认完整响应。",
    timeout: "模型请求发生传输或服务端超时。",
    unknown: "模型调用失败，但现有证据不足以确定具体原因。",
  };
  const description = failure.providerCategory
    ? provider[failure.providerCategory]
    : failure.code === "model_timeout:first_event"
      ? "等待模型首个事件超时。"
      : failure.code === "model_timeout:idle"
        ? "模型响应流长时间没有新事件，已超时停止。"
        : failure.code === "model_timeout:total"
          ? "模型请求达到总时限，已停止等待。"
          : failure.code === "model_cancelled"
            ? "模型请求已取消。"
            : failure.code === "model_stream_receipt_failed"
              ? "模型用量回执未能确认持久化，不能把部分输出作为可执行结果。"
              : failure.code === "model_stream_incomplete"
                ? "模型响应流提前结束，未收到完整终态。"
                : "模型响应流发生异常，具体原因尚未确定。";
  return `${description}（${failure.code}）本轮已暂停，当前网页和进度已保留，不会自动重发或追加预算。未确认的用量继续按预留处理，不代表本次免费或本地预算已耗尽。请排查后显式返回控制；此前已完成的操作不会因本次错误而撤销。`;
}
