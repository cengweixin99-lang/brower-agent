import { mergePreview, type PreviewMessage, parsePreview } from "@pba/contracts/preview";
import { type Execution, uuid } from "@pba/contracts/workbench";
import type { Runtime } from "@pba/runtime";
import type { FastifyInstance } from "fastify";

export interface PreviewRuntimeResolver {
  assertCurrent(runId: string, epoch: number): Promise<Execution>;
  resolveConversation(conversationId: string, workspaceId?: string): Promise<Runtime>;
}

// Ephemeral display only: never an action, checkpoint or completion authority.
export function previewRoutes(server: FastifyInstance, runtime: Runtime, resolver?: PreviewRuntimeResolver) {
  const subscribers = new Map<string, Set<(value: unknown) => void>>();
  const closers = new Set<() => void>();
  // Bounded, process-local replay; no model text is persisted or logged.
  const cache = new Map<string, { conversationId: string; at: number; value: PreviewMessage }>();
  function prune() {
    for (const [key, entry] of cache) if (Date.now() - entry.at > 600_000) cache.delete(key);
    while (cache.size > 512) cache.delete(cache.keys().next().value ?? "");
  }
  const expiry = setInterval(prune, 60_000);
  expiry.unref();
  server.addHook("preClose", async () => {
    clearInterval(expiry);
    cache.clear();
    for (const close of closers) close();
  });
  server.post("/internal/preview", async (request, reply) => {
    const token = process.env.PBA_WORKBENCH_TOKEN;
    if (!token || request.headers.authorization !== `Bearer ${token}`)
      return reply.code(401).send({ error: "unauthorized" });
    const value = parsePreview(request.body);
    const execution = resolver
      ? await resolver.assertCurrent(value.runId, value.epoch)
      : await runtime.assertCurrent(value.runId, value.epoch);
    const key = `${value.runId}/${value.epoch}/${value.messageId}`;
    const previous = cache.get(key);
    if (previous && mergePreview([previous.value], value)[0] !== value) return { ok: true };
    cache.set(key, { conversationId: execution.run.conversationId, at: Date.now(), value });
    prune();
    for (const send of subscribers.get(execution.run.conversationId) ?? []) send(value);
    return { ok: true };
  });
  server.get<{ Params: { id: string } }>("/conversations/:id/stream", async (request, reply) => {
    const id = uuid(request.params.id);
    const headerId =
      typeof request.headers["x-pba-workspace-id"] === "string"
        ? request.headers["x-pba-workspace-id"].trim()
        : "";
    const queryObj =
      request.query && typeof request.query === "object"
        ? (request.query as Record<string, unknown>)
        : undefined;
    const queryId = typeof queryObj?.workspaceId === "string" ? queryObj.workspaceId.trim() : "";
    const workspaceId = headerId || queryId || undefined;
    const targetRuntime = resolver ? await resolver.resolveConversation(id, workspaceId) : runtime;
    await targetRuntime.view(id); // Validate ownership/existence before opening headers.
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    });
    const listeners = subscribers.get(id) ?? new Set<(value: unknown) => void>();
    subscribers.set(id, listeners);
    const close = () => {
      clearInterval(heartbeat);
      listeners.delete(send);
      if (!listeners.size) subscribers.delete(id);
      closers.delete(close);
      reply.raw.end();
    };
    const send = (value: unknown) => {
      // Slow readers reconnect rather than accumulating unbounded model text.
      if (!reply.raw.write(`event: preview\ndata: ${JSON.stringify(value)}\n\n`)) close();
    };
    const heartbeat = setInterval(() => {
      if (!reply.raw.write(": heartbeat\n\n")) close();
    }, 15000);
    listeners.add(send);
    closers.add(close);
    reply.raw.once("close", close);
    reply.raw.write("event: reset\ndata: {}\n\n");
    prune();
    for (const entry of cache.values()) if (entry.conversationId === id) send(entry.value);
  });
}
