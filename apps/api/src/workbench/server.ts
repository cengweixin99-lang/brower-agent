import {
  MAX_ATTACHMENT_BYTES,
  nonnegative,
  parseMeta,
  parseTaskContract,
  RuntimeError,
  record,
  text,
  uuid,
} from "@pba/contracts/workbench";
import { traceHttp } from "@pba/diagnostics/http";
import {
  Runtime,
  type TaskScheduler,
  terminal,
  type WorkspaceFiles,
  type WorkspaceRegistry,
} from "@pba/runtime";
import Fastify from "fastify";
import { type PreviewRuntimeResolver, previewRoutes } from "./preview.ts";
import { registerSchedulerRoutes } from "./scheduler-routes.ts";
import { registerStaticUi } from "./static.ts";
import { registerWorkspaceRoutes } from "./workspace-routes.ts";

export interface WorkbenchSettingsSnapshot {
  mode: string;
  provider: string;
  modelId: string;
  visionModelId?: string;
  baseUrl: string;
  keyConfigured: boolean;
  keyStorage: "keychain" | "env";
  maxRequests: number;
  tokenBudget: number;
  browserMode: string;
  allowModelCalls: boolean;
  editable: boolean;
}

export interface WorkbenchSettingsUpdate {
  modelId?: string;
  visionModelId?: string;
  baseUrl?: string;
  apiKey?: string;
  maxRequests?: number;
  tokenBudget?: number;
}

export interface WorkbenchSettingsAdapter {
  read: () => WorkbenchSettingsSnapshot;
  test: () => Promise<{ ok: boolean; status: number | null; latencyMs: number; message: string }>;
  save?: (update: WorkbenchSettingsUpdate) => Promise<WorkbenchSettingsSnapshot>;
}

export interface HandoffStatusSnapshot {
  url: string;
  title: string;
  requiresLogin: boolean;
  hasQrCode: boolean;
  hasPasswordInput: boolean;
  loginError: string | null;
  screenshot: string | null;
  mimeType: "image/jpeg";
  gateKind?: "login_qr" | "login_form" | "human_verify" | "app_redirect" | "none";
  qrScreenshot?: string | null;
}

function sanitizeUrl(raw: string | undefined | null): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:")
      return `${parsed.origin}${parsed.pathname}`;
    return parsed.protocol;
  } catch {
    return raw.split(/[?#]/, 1)[0] ?? "";
  }
}

function decodeBase64Attachment(raw: unknown): Buffer {
  if (typeof raw !== "string") throw new RuntimeError("invalid_attachment_base64", 400);
  const cleaned = raw
    .trim()
    .replace(/^data:[^;]+;base64,/i, "")
    .replace(/\s+/g, "");
  if (cleaned.length === 0) return Buffer.alloc(0);
  if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new RuntimeError("invalid_attachment_base64", 400);
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > MAX_ATTACHMENT_BYTES + 4) {
    throw new RuntimeError("attachment_too_large", 413);
  }
  const buffer = Buffer.from(cleaned, "base64");
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw new RuntimeError("attachment_too_large", 413);
  }
  return buffer;
}

function requestedWorkspaceId(request: {
  headers: Record<string, unknown>;
  query: unknown;
}): string | undefined {
  const rawHeader = request.headers["x-pba-workspace-id"];
  const headerId = typeof rawHeader === "string" ? rawHeader.trim() : "";
  if (headerId) return headerId;
  if (request.query && typeof request.query === "object") {
    const queryId = (request.query as Record<string, unknown>).workspaceId;
    if (typeof queryId === "string" && queryId.trim()) return queryId.trim();
  }
  return undefined;
}

export interface WorkbenchServerOptions {
  clearProfileData?: (profileId: string) => Promise<{ ok: boolean; cleared: boolean }>;
  staticDir?: string;
  registry?: WorkspaceRegistry;
  scheduler?: TaskScheduler;
  now?: () => number;
}

export function workbenchServer(
  runtime: Runtime,
  model = { mode: "mock", name: "模拟模型" },
  settings?: WorkbenchSettingsAdapter,
  handoffStatus?: (sessionId: string, withImage: boolean) => Promise<HandoffStatusSnapshot>,
  options?: WorkbenchServerOptions,
) {
  const server = Fastify({
    logger: false,
    bodyLimit: 20 * 1024 * 1024,
    rewriteUrl(req) {
      const url = req.url ?? "/";
      if (url === "/workbench-api") return "/";
      if (url.startsWith("/workbench-api/")) return url.slice("/workbench-api".length);
      if (url.startsWith("/workbench-api?")) return `/${url.slice("/workbench-api".length)}`;
      return url;
    },
  });
  traceHttp(server, "api");
  const registry = options?.registry;
  const runtimeCache = new Map<string, Runtime>([[runtime.workspaceId, runtime]]);
  const runWorkspaceCache = new Map<string, string>();

  async function runtimeFor(workspaceId?: string): Promise<Runtime> {
    const targetId = workspaceId?.trim() || runtime.workspaceId;
    if (targetId === runtime.workspaceId) return runtime;
    if (!registry) throw new RuntimeError("workspace_not_found", 404);
    await registry.require(targetId);
    let cached = runtimeCache.get(targetId);
    if (!cached) {
      cached = new Runtime(runtime.store, targetId, runtime.newId, runtime.maxConcurrentRuns);
      runtimeCache.set(targetId, cached);
    }
    return cached;
  }

  function resolveRequestRuntime(request: {
    headers: Record<string, unknown>;
    query: unknown;
  }): Promise<Runtime> {
    return runtimeFor(requestedWorkspaceId(request));
  }

  async function filesFor(workspaceId: string): Promise<WorkspaceFiles | null> {
    if (!registry) return null;
    return registry.files(workspaceId);
  }

  const previewResolver: PreviewRuntimeResolver = {
    async assertCurrent(runId, epoch) {
      const cachedWorkspace = runWorkspaceCache.get(runId);
      if (cachedWorkspace) {
        try {
          const target = await runtimeFor(cachedWorkspace);
          return await target.assertCurrent(runId, epoch);
        } catch (error) {
          if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
          runWorkspaceCache.delete(runId);
        }
      }
      try {
        const execution = await runtime.assertCurrent(runId, epoch);
        runWorkspaceCache.set(runId, runtime.workspaceId);
        return execution;
      } catch (error) {
        if (!(error instanceof RuntimeError && error.statusCode === 404) || !registry) throw error;
      }
      for (const workspace of await registry.list()) {
        if (workspace.id === runtime.workspaceId) continue;
        try {
          const target = await runtimeFor(workspace.id);
          const execution = await target.assertCurrent(runId, epoch);
          runWorkspaceCache.set(runId, workspace.id);
          return execution;
        } catch (error) {
          if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
        }
      }
      throw new RuntimeError("not_found", 404);
    },
    async resolveConversation(conversationId, workspaceId) {
      if (workspaceId) return runtimeFor(workspaceId);
      try {
        await runtime.view(conversationId);
        return runtime;
      } catch (error) {
        if (!(error instanceof RuntimeError && error.statusCode === 404) || !registry) return runtime;
      }
      for (const workspace of await registry.list()) {
        if (workspace.id === runtime.workspaceId) continue;
        try {
          const target = await runtimeFor(workspace.id);
          await target.view(conversationId);
          return target;
        } catch (error) {
          if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
        }
      }
      return runtime;
    },
  };

  // Local-only UI. Block cross-origin writes; no CORS grants for arbitrary websites.
  server.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (!origin) return;
    const allowedOrigins = new Set([
      `http://127.0.0.1:${process.env.PBA_WORKBENCH_WEB_PORT ?? 5175}`,
      `http://127.0.0.1:${process.env.PBA_WORKBENCH_API_PORT ?? 34100}`,
    ]);
    if (!allowedOrigins.has(origin)) return reply.code(403).send({ error: "origin_rejected" });
  });
  server.setErrorHandler((error, _request, reply) => {
    if (error instanceof RuntimeError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    const statusCode =
      error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : 500;
    if (statusCode === 413) {
      return reply.code(413).send({ error: "attachment_too_large" });
    }
    return reply.code(500).send({ error: "internal_error" });
  });
  previewRoutes(server, runtime, previewResolver);
  const currentSettings = (): WorkbenchSettingsSnapshot =>
    settings
      ? settings.read()
      : {
          mode: model.mode,
          provider: model.mode === "pi" ? "openai-compatible" : "mock",
          modelId: model.name,
          baseUrl: "",
          keyConfigured: false,
          keyStorage: "env",
          maxRequests: 60,
          tokenBudget: 2_000_000,
          browserMode: "desktop",
          allowModelCalls: model.mode === "pi",
          editable: false,
        };
  server.get("/healthz", async () => ({ ok: true, ...model, architecture: "workbench" }));
  server.get("/settings", async () => currentSettings());
  server.get("/workspaces", async () => ({
    workspaces: registry ? await registry.list() : [],
    defaultWorkspaceId: registry ? registry.defaultWorkspaceId : runtime.workspaceId,
  }));
  server.post("/workspaces", async (request, reply) => {
    if (!registry) throw new RuntimeError("workspace_registry_unavailable", 501);
    const body = record(request.body);
    const name = text(body.name, 120).trim();
    const rawRoot = body.rootPath;
    const rootPath =
      rawRoot === undefined || rawRoot === null || rawRoot === "" ? undefined : text(rawRoot, 2048).trim();
    const created = await registry.create({ name, ...(rootPath ? { rootPath } : {}) });
    const wsRuntime = await runtimeFor(created.id);
    if ((await wsRuntime.profiles()).length === 0) {
      await wsRuntime.createProfile({ commandId: wsRuntime.newId(), expectedVersion: 0 }, "默认身份");
    }
    return reply.code(201).send(created);
  });
  server.delete<{ Params: { id: string } }>("/workspaces/:id", async (request) => {
    if (!registry) throw new RuntimeError("workspace_registry_unavailable", 501);
    const id = text(request.params.id, 128).trim();
    const target = await registry.require(id);
    if (target.id === registry.defaultWorkspaceId || target.isDefault) {
      throw new RuntimeError("cannot_remove_default_workspace", 409);
    }
    const wsRuntime = await runtimeFor(target.id);
    const conversations = await wsRuntime.conversations();
    if (conversations.some((c) => c.activeStatus !== undefined && !terminal(c.activeStatus))) {
      throw new RuntimeError("workspace_has_active_runs", 409);
    }
    await wsRuntime.schedules.removeAll();
    await registry.remove(target.id);
    runtimeCache.delete(target.id);
    return { ok: true };
  });
  registerWorkspaceRoutes(server, {
    runtime,
    ...(registry ? { registry } : {}),
    runtimeFor,
    resolveRequestRuntime,
  });
  const scheduler = options?.scheduler;
  const schedulerClock = options?.now ?? (scheduler ? () => scheduler.currentTimeMs() : undefined);
  registerSchedulerRoutes(server, {
    runtime,
    ...(registry ? { registry } : {}),
    runtimeFor,
    resolveRequestRuntime,
    registerRunWorkspace: (runId, wsId) => {
      runWorkspaceCache.set(runId, wsId);
    },
    ...(schedulerClock ? { now: schedulerClock } : {}),
  });
  server.get("/diagnostics/export", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const activeRuntime = await resolveRequestRuntime(request);
    const snap = currentSettings();
    const list = await activeRuntime.conversations();
    const recent = list.slice(-20);
    const conversations = [];
    for (const item of recent) {
      try {
        const view = await activeRuntime.view(item.id);
        conversations.push({
          id: view.conversation.id,
          version: view.conversation.version,
          archived: view.conversation.archived,
          messageCount: view.messages.length,
          browser: {
            state: view.browser.state,
            recovery: view.browser.recovery,
            url: sanitizeUrl(view.browser.url),
            leaseState: view.lease.state,
            epoch: view.lease.epoch,
          },
          runs: view.runs.slice(-20).map((run) => ({
            id: run.id,
            status: run.status,
            reason: run.reason,
            epoch: run.epoch,
            steps: run.steps,
            error: run.error,
            taskKind: run.task?.kind ?? null,
            modelRecovery: run.modelRecovery
              ? {
                  consecutive: run.modelRecovery.consecutive,
                  total: run.modelRecovery.total,
                }
              : null,
          })),
          actions: view.actions.slice(-50).map((action) => ({
            id: action.id,
            runId: action.runId,
            type: action.request.type,
            url:
              action.request.type === "navigate"
                ? sanitizeUrl(action.request.url)
                : action.binding
                  ? sanitizeUrl(action.binding.url)
                  : null,
            phase: action.phase,
            outcome: action.outcome,
            permissionLevel: action.permission?.level ?? null,
            permissionDecision: action.permission?.decision ?? null,
          })),
          costs: view.costs.map((cost) => ({
            runId: cost.runId,
            currency: cost.currency,
            limitMicros: cost.limitMicros,
            settledMicros: cost.settledMicros,
            reservedMicros: cost.reservedMicros,
            unknownMicros: cost.unknownMicros,
            availableMicros: cost.availableMicros,
            requests: cost.requests,
            unknownRequests: cost.unknownRequests,
            overrun: cost.overrun,
            usage: {
              input: cost.usage.input,
              output: cost.usage.output,
              cacheRead: cost.usage.cacheRead,
              cacheWrite: cost.usage.cacheWrite,
            },
          })),
        });
      } catch {
        // Skip conversations that disappear mid-export.
      }
    }
    return {
      generatedAt: new Date().toISOString(),
      model: { mode: model.mode, name: model.name },
      settings: {
        mode: snap.mode,
        provider: snap.provider,
        modelId: snap.modelId,
        ...(snap.visionModelId ? { visionModelId: snap.visionModelId } : {}),
        baseUrl: sanitizeUrl(snap.baseUrl),
        keyConfigured: snap.keyConfigured,
        keyStorage: snap.keyStorage,
        maxRequests: snap.maxRequests,
        tokenBudget: snap.tokenBudget,
        browserMode: snap.browserMode,
        allowModelCalls: snap.allowModelCalls,
        editable: snap.editable,
      },
      conversations,
    };
  });
  server.post("/settings/test", async () =>
    settings ? settings.test() : { ok: true, status: 200, latencyMs: 0, message: "模拟模式无需外部接口" },
  );
  server.post("/settings", async (request) => {
    if (!settings?.save) throw new RuntimeError("settings_readonly", 400);
    const body = record(request.body);
    const update: WorkbenchSettingsUpdate = {};
    if (body.modelId !== undefined) {
      const value = text(body.modelId, 120).trim();
      if (/[\r\n]/.test(value)) throw new RuntimeError("invalid_model_id", 400);
      update.modelId = value;
    }
    if (body.visionModelId !== undefined) {
      if (typeof body.visionModelId !== "string") throw new RuntimeError("invalid_vision_model_id", 400);
      const value = body.visionModelId.trim();
      if (value.length > 120 || /[\r\n]/.test(value)) throw new RuntimeError("invalid_vision_model_id", 400);
      update.visionModelId = value;
    }
    if (body.baseUrl !== undefined) {
      const raw = text(body.baseUrl, 500).trim();
      if (/[\r\n]/.test(raw)) throw new RuntimeError("invalid_base_url", 400);
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch {
        throw new RuntimeError("invalid_base_url", 400);
      }
      const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
      if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback))
        throw new RuntimeError("base_url_must_be_https", 400);
      update.baseUrl = raw;
    }
    if (body.apiKey !== undefined && typeof body.apiKey === "string" && body.apiKey.trim()) {
      const key = body.apiKey.trim();
      if (key.length > 500 || /[\r\n]/.test(key)) throw new RuntimeError("invalid_api_key", 400);
      update.apiKey = key;
    }
    if (body.maxRequests !== undefined) {
      const n = Number(body.maxRequests);
      if (!Number.isSafeInteger(n) || n < 1 || n > 200) throw new RuntimeError("invalid_max_requests", 400);
      update.maxRequests = n;
    }
    if (body.tokenBudget !== undefined) {
      const n = Number(body.tokenBudget);
      if (!Number.isSafeInteger(n) || n < 10000 || n > 10_000_000)
        throw new RuntimeError("invalid_token_budget", 400);
      update.tokenBudget = n;
    }
    return settings.save(update);
  });
  server.get("/profiles", async (request) => (await resolveRequestRuntime(request)).profiles());
  server.post("/profiles", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const body = record(request.body);
    return { id: await activeRuntime.createProfile(parseMeta(body), text(body.name, 100)) };
  });
  server.post<{ Params: { id: string } }>("/profiles/:id/clear-data", async (request, reply) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const id = uuid(request.params.id);
    const profiles = await activeRuntime.profiles();
    if (!profiles.some((profile) => profile.id === id)) throw new RuntimeError("profile_not_found", 404);
    if (!options?.clearProfileData) {
      return reply.code(501).send({ ok: false, cleared: false, error: "desktop_bridge_unavailable" });
    }
    try {
      return await options.clearProfileData(id);
    } catch (error) {
      if (error instanceof RuntimeError) {
        return reply.code(error.statusCode).send({ ok: false, cleared: false, error: error.message });
      }
      throw error;
    }
  });
  server.get<{ Params: { id: string } }>("/conversations/:id", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const id = uuid(request.params.id);
    const view = await activeRuntime.view(id);
    const wsFiles = await filesFor(activeRuntime.workspaceId);
    if (wsFiles) {
      return { ...view, attachments: await wsFiles.listAttachments(id) };
    }
    return view;
  });
  server.get<{ Params: { id: string } }>("/conversations/:id/attachments", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const id = uuid(request.params.id);
    await activeRuntime.view(id);
    const wsFiles = await filesFor(activeRuntime.workspaceId);
    return { attachments: wsFiles ? await wsFiles.listAttachments(id) : [] };
  });
  server.post<{ Params: { id: string } }>("/conversations/:id/attachments", async (request, reply) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const id = uuid(request.params.id);
    await activeRuntime.view(id);
    const wsFiles = await filesFor(activeRuntime.workspaceId);
    if (!wsFiles) throw new RuntimeError("workspace_registry_unavailable", 501);
    const body = record(request.body);
    const name = text(body.name, 260);
    const mimeType =
      typeof body.mimeType === "string" && body.mimeType.trim()
        ? body.mimeType.trim().slice(0, 120)
        : undefined;
    const buffer = decodeBase64Attachment(body.dataBase64);
    const saved = await wsFiles.saveAttachment(id, {
      name,
      ...(mimeType ? { mimeType } : {}),
      buffer,
    });
    return reply.code(201).send(saved);
  });
  server.delete<{ Params: { id: string; attachmentId: string } }>(
    "/conversations/:id/attachments/:attachmentId",
    async (request) => {
      const activeRuntime = await resolveRequestRuntime(request);
      const id = uuid(request.params.id);
      const attachmentId = uuid(request.params.attachmentId);
      await activeRuntime.view(id);
      const wsFiles = await filesFor(activeRuntime.workspaceId);
      if (!wsFiles) throw new RuntimeError("workspace_registry_unavailable", 501);
      const deleted = await wsFiles.deleteAttachment(id, attachmentId);
      if (!deleted) throw new RuntimeError("attachment_not_found", 404);
      return { ok: true };
    },
  );
  server.get<{ Params: { id: string }; Querystring: { image?: string } }>(
    "/conversations/:id/handoff-status",
    async (request) => {
      const id = uuid(request.params.id);
      const activeRuntime = await previewResolver.resolveConversation(id, requestedWorkspaceId(request));
      const view = await activeRuntime.view(id);
      const withImage = request.query?.image !== "0";
      if (handoffStatus) return handoffStatus(view.browser.id, withImage);
      return {
        url: view.browser.url,
        title: view.browser.title,
        requiresLogin: false,
        hasQrCode: false,
        hasPasswordInput: false,
        loginError: null,
        screenshot: null,
        mimeType: "image/jpeg",
        gateKind: "none",
        qrScreenshot: null,
      } satisfies HandoffStatusSnapshot;
    },
  );
  server.post<{ Params: { id: string } }>("/conversations/:id/rename", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const body = record(request.body);
    return {
      id: await activeRuntime.renameConversation(
        uuid(request.params.id),
        parseMeta(body),
        text(body.title, 200),
      ),
    };
  });
  server.post<{ Params: { id: string } }>("/conversations/:id/archive", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const body = record(request.body);
    return {
      id: await activeRuntime.archiveConversation(
        uuid(request.params.id),
        parseMeta(body),
        body.archived !== false,
      ),
    };
  });
  server.post<{ Params: { id: string } }>("/conversations/:id/messages", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const body = record(request.body);
    const runId = await activeRuntime.message(
      uuid(request.params.id),
      parseMeta(body),
      text(body.text),
      body.task === undefined ? undefined : { ...parseTaskContract(body.task), source: "explicit" },
    );
    runWorkspaceCache.set(runId, activeRuntime.workspaceId);
    return { id: runId };
  });
  server.post<{ Params: { id: string } }>("/runs/:id/commands", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const body = record(request.body);
    const type = body.type;
    if (type !== "stop" && type !== "pause" && type !== "resume" && type !== "handoff")
      throw new RuntimeError("command_not_available", 400);
    return { id: await activeRuntime.control(uuid(request.params.id), parseMeta(body), type) };
  });
  server.post<{ Params: { id: string } }>("/runs/:id/budget", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const body = record(request.body);
    return {
      id: await activeRuntime.billing.extend(
        uuid(request.params.id),
        parseMeta(body),
        nonnegative(body.additionalMicros),
        nonnegative(body.additionalRequests),
      ),
    };
  });
  server.post<{ Params: { id: string } }>("/approvals/:id/decision", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const b = record(request.body);
    if (b.decision !== "approved" && b.decision !== "denied") throw new RuntimeError("invalid_decision", 400);
    return {
      id: await activeRuntime.permissions.decide(
        uuid(request.params.id),
        parseMeta(b),
        text(b.digest, 128),
        b.decision,
      ),
    };
  });
  server.post<{ Params: { id: string } }>("/actions/:id/resolve", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const b = record(request.body);
    if (b.conclusion !== "occurred" && b.conclusion !== "not_occurred" && b.conclusion !== "unknown")
      throw new RuntimeError("invalid_conclusion", 400);
    return {
      id: await activeRuntime.permissions.resolve(
        uuid(request.params.id),
        parseMeta(b),
        b.conclusion,
        text(b.evidence, 2000),
      ),
    };
  });
  if (options?.staticDir) registerStaticUi(server, options.staticDir);
  return server;
}
