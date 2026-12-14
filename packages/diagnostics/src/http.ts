import type { FastifyInstance, FastifyRequest } from "fastify";
import { type Context, correlation, emit, errorFields, inContext, newContext, validId } from "./index.ts";

export function traceHttp(server: FastifyInstance, service: string, acceptParent = false): void {
  const requests = new WeakMap<FastifyRequest, { scope: Context; start: number; ended?: boolean }>();
  const event = (request: FastifyRequest) => `${request.method} ${request.routeOptions.url ?? "unmatched"}`;
  server.addHook("onRequest", (request, reply, done) => {
    const traceId = acceptParent ? validId(request.headers["x-pba-trace-id"]) : undefined;
    const spanId = traceId ? validId(request.headers["x-pba-parent-span-id"]) : undefined;
    const scope = newContext({
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {}),
      ...(acceptParent
        ? correlation({
            runId: request.headers["x-pba-run-id"],
            sessionId: request.headers["x-pba-session-id"],
            modelCallId: request.headers["x-pba-model-call-id"],
            actionId: request.headers["x-pba-action-id"],
            observationId: request.headers["x-pba-observation-id"],
            documentId: request.headers["x-pba-document-id"],
            epoch: Number(request.headers["x-pba-epoch"]),
          })
        : {}),
    });
    requests.set(request, { scope, start: performance.now() });
    reply.header("x-pba-trace-id", scope.traceId);
    inContext(scope, () => {
      emit(service, event(request), "started");
      done();
    });
  });
  server.addHook("preHandler", async (request) => {
    const state = requests.get(request);
    if (!state) return;
    Object.assign(state.scope, correlation(request.body));
    const body = request.body as { action?: { target?: unknown } } | undefined;
    if (body?.action?.target) Object.assign(state.scope, correlation(body.action.target));
    const params = request.params as Record<string, unknown> | undefined;
    if (request.routeOptions.url?.startsWith("/runs/"))
      Object.assign(state.scope, correlation({ runId: params?.id }));
  });
  server.addHook("onSend", async (request, reply, payload) => {
    // The message endpoint returns a Run ID. Link scheduling to later worker attempts
    // without adding nondeterministic tracing I/O to Temporal workflows.
    if (
      request.routeOptions.url === "/conversations/:id/messages" &&
      reply.statusCode < 400 &&
      typeof payload === "string"
    ) {
      const state = requests.get(request);
      try {
        const value = JSON.parse(payload) as { id?: unknown };
        if (state) Object.assign(state.scope, correlation({ runId: value.id }));
      } catch {
        /* tracing must never alter the response */
      }
    }
    return payload;
  });
  server.addHook("onError", async (request, _reply, error) => {
    const state = requests.get(request);
    if (state) emit(service, event(request), "error", errorFields(error), state.scope);
  });
  server.addHook("onResponse", async (request, reply) => {
    const state = requests.get(request);
    if (state && !state.ended) {
      state.ended = true;
      emit(
        service,
        event(request),
        reply.statusCode >= 400 ? "error" : "ok",
        {
          statusCode: reply.statusCode,
          durationMs: Math.round(performance.now() - state.start),
        },
        state.scope,
      );
    }
  });
  const interrupted = (request: FastifyRequest, code: string) => {
    const state = requests.get(request);
    if (!state || state.ended) return;
    state.ended = true;
    emit(
      service,
      event(request),
      "error",
      { errorCode: code, durationMs: Math.round(performance.now() - state.start) },
      state.scope,
    );
  };
  server.addHook("onRequestAbort", async (request) => interrupted(request, "http_aborted"));
  server.addHook("onTimeout", async (request) => interrupted(request, "http_timeout"));
}
