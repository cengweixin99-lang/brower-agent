import {
  nonnegative,
  parseMeta,
  parseTaskContract,
  RuntimeError,
  record,
  text,
  uuid,
} from "@pba/contracts/workbench";
import { traceHttp } from "@pba/diagnostics/http";
import type { Runtime } from "@pba/runtime";
import Fastify from "fastify";
import { previewRoutes } from "./preview.ts";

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

export function workbenchServer(
  runtime: Runtime,
  model = { mode: "mock", name: "模拟模型" },
  settings?: WorkbenchSettingsAdapter,
  handoffStatus?: (sessionId: string, withImage: boolean) => Promise<HandoffStatusSnapshot>,
) {
  const server = Fastify({ logger: false, bodyLimit: 16384 });
  traceHttp(server, "api");
  // Local-only UI. Block cross-origin writes; no CORS grants for arbitrary websites.
  server.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${process.env.PBA_WORKBENCH_WEB_PORT ?? 5175}`)
      return reply.code(403).send({ error: "origin_rejected" });
  });
  server.setErrorHandler((error, _request, reply) => {
    reply
      .code(error instanceof RuntimeError ? error.statusCode : 500)
      .send({ error: error instanceof RuntimeError ? error.message : "internal_error" });
  });
  previewRoutes(server, runtime);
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
          maxRequests: 24,
          tokenBudget: 200000,
          browserMode: "desktop",
          allowModelCalls: model.mode === "pi",
          editable: false,
        };
  server.get("/healthz", async () => ({ ok: true, ...model, architecture: "workbench" }));
  server.get("/settings", async () => currentSettings());
  server.get("/diagnostics/export", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const snap = currentSettings();
    const list = await runtime.conversations();
    const recent = list.slice(-20);
    const conversations = [];
    for (const item of recent) {
      try {
        const view = await runtime.view(item.id);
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
      if (!Number.isSafeInteger(n) || n < 10000 || n > 5_000_000)
        throw new RuntimeError("invalid_token_budget", 400);
      update.tokenBudget = n;
    }
    return settings.save(update);
  });
  server.get("/profiles", async () => runtime.profiles());
  server.post("/profiles", async (request) => {
    const body = record(request.body);
    return { id: await runtime.createProfile(parseMeta(body), text(body.name, 100)) };
  });
  server.get("/conversations", async () => runtime.conversations());
  server.post("/conversations", async (request) => {
    const body = record(request.body);
    return {
      id: await runtime.createConversation(parseMeta(body), uuid(body.profileId), text(body.title, 200)),
    };
  });
  server.get<{ Params: { id: string } }>("/conversations/:id", async (request) =>
    runtime.view(uuid(request.params.id)),
  );
  server.get<{ Params: { id: string }; Querystring: { image?: string } }>(
    "/conversations/:id/handoff-status",
    async (request) => {
      const view = await runtime.view(uuid(request.params.id));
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
    const body = record(request.body);
    return {
      id: await runtime.renameConversation(uuid(request.params.id), parseMeta(body), text(body.title, 200)),
    };
  });
  server.post<{ Params: { id: string } }>("/conversations/:id/archive", async (request) => {
    const body = record(request.body);
    return {
      id: await runtime.archiveConversation(
        uuid(request.params.id),
        parseMeta(body),
        body.archived !== false,
      ),
    };
  });
  server.post<{ Params: { id: string } }>("/conversations/:id/messages", async (request) => {
    const body = record(request.body);
    return {
      id: await runtime.message(
        uuid(request.params.id),
        parseMeta(body),
        text(body.text),
        body.task === undefined ? undefined : { ...parseTaskContract(body.task), source: "explicit" },
      ),
    };
  });
  server.post<{ Params: { id: string } }>("/runs/:id/commands", async (request) => {
    const body = record(request.body);
    const type = body.type;
    if (type !== "stop" && type !== "pause" && type !== "resume" && type !== "handoff")
      throw new RuntimeError("command_not_available", 400);
    return { id: await runtime.control(uuid(request.params.id), parseMeta(body), type) };
  });
  server.post<{ Params: { id: string } }>("/runs/:id/budget", async (request) => {
    const body = record(request.body);
    return {
      id: await runtime.billing.extend(
        uuid(request.params.id),
        parseMeta(body),
        nonnegative(body.additionalMicros),
        nonnegative(body.additionalRequests),
      ),
    };
  });
  server.post<{ Params: { id: string } }>("/approvals/:id/decision", async (request) => {
    const b = record(request.body);
    if (b.decision !== "approved" && b.decision !== "denied") throw new RuntimeError("invalid_decision", 400);
    return {
      id: await runtime.permissions.decide(
        uuid(request.params.id),
        parseMeta(b),
        text(b.digest, 128),
        b.decision,
      ),
    };
  });
  server.post<{ Params: { id: string } }>("/actions/:id/resolve", async (request) => {
    const b = record(request.body);
    if (b.conclusion !== "occurred" && b.conclusion !== "not_occurred" && b.conclusion !== "unknown")
      throw new RuntimeError("invalid_conclusion", 400);
    return {
      id: await runtime.permissions.resolve(
        uuid(request.params.id),
        parseMeta(b),
        b.conclusion,
        text(b.evidence, 2000),
      ),
    };
  });
  return server;
}
