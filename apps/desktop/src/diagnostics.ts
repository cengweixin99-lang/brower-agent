import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { appendTrace } from "@pba/diagnostics/sink";

const routes = new Set([
  "/ping",
  "/claim",
  "/workbench-control",
  "/workbench-visibility",
  "/workbench-attach",
  "/workbench-page",
  "/workbench-snapshot",
  "/workbench-tabs",
  "/workbench-tab-open",
  "/workbench-tab-switch",
  "/workbench-tab-close",
]);
function id(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)
    ? value
    : undefined;
}
export type DesktopEventName =
  | "page.crashed"
  | "page.destroyed"
  | "page.destroy_throttled"
  | "page.load_failed"
  | "gateway.heartbeat_lost"
  | "user.takeover_requested";

export function desktopEvent(
  event: DesktopEventName,
  sessionId?: string | null,
  attributes?: Record<string, string | number | boolean>,
  statusOverride?: "info" | "error",
): void {
  appendTrace("desktop", {
    traceId: randomUUID(),
    spanId: randomUUID(),
    ...(id(sessionId) ? { sessionId } : {}),
    event,
    status: statusOverride ?? (event === "user.takeover_requested" ? "info" : "error"),
    ...(attributes && Object.keys(attributes).length > 0 ? { attributes } : {}),
  });
}
// Start after authentication. No URL, body, profile, token or error message is retained.
export function bridgeTrace(request: IncomingMessage, response: ServerResponse) {
  const traceId = id(request.headers["x-pba-trace-id"]);
  const parentSpanId = traceId ? id(request.headers["x-pba-parent-span-id"]) : undefined;
  const scope: {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    runId?: string;
    sessionId?: string;
    epoch?: number;
  } = {
    traceId: traceId ?? randomUUID(),
    spanId: randomUUID(),
    ...(parentSpanId ? { parentSpanId } : {}),
  };
  const runId = id(request.headers["x-pba-run-id"]);
  if (runId) scope.runId = runId;
  const sessionId = id(request.headers["x-pba-session-id"]);
  if (sessionId) scope.sessionId = sessionId;
  const epoch = Number(request.headers["x-pba-epoch"]);
  if (Number.isSafeInteger(epoch) && epoch >= 0) scope.epoch = epoch;
  const event = `POST ${routes.has(request.url ?? "") ? request.url : "unmatched"}`;
  const start = performance.now();
  let failed = false;
  let finished = false;
  appendTrace("desktop", { ...scope, event, status: "started" });
  response.setHeader("x-pba-trace-id", scope.traceId);
  const end = () => {
    if (finished) return;
    finished = true;
    appendTrace("desktop", {
      ...scope,
      event,
      status: failed || !response.writableFinished || response.statusCode >= 400 ? "error" : "ok",
      durationMs: Math.round(performance.now() - start),
      statusCode: response.statusCode,
      ...(!response.writableFinished ? { errorCode: "bridge_aborted" } : {}),
    });
  };
  response.once("finish", end);
  response.once("close", end);
  return {
    correlate(input: unknown) {
      if (!input || typeof input !== "object") return;
      const value = input as Record<string, unknown>;
      const sessionId = id(request.url === "/claim" ? value.browserSessionId : value.sessionId);
      if (sessionId) scope.sessionId = sessionId;
      if (request.url === "/claim" && id(value.sessionId)) scope.runId = String(value.sessionId);
    },
    error() {
      failed = true;
    },
  };
}
export function traceCommand<T>(work: () => T): T {
  const scope = { traceId: randomUUID(), spanId: randomUUID(), event: "ipc.browser.command" };
  const start = performance.now();
  appendTrace("desktop", { ...scope, status: "started" });
  try {
    const result = work();
    appendTrace("desktop", { ...scope, status: "ok", durationMs: Math.round(performance.now() - start) });
    return result;
  } catch (error) {
    appendTrace("desktop", { ...scope, status: "error", durationMs: Math.round(performance.now() - start) });
    throw error;
  }
}
