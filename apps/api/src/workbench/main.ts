import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { RuntimeError } from "@pba/contracts/workbench";
import { emit, errorFields, newContext } from "@pba/diagnostics";
import { createWorkbenchStore } from "@pba/persistence/workbench";
import { Runtime, TaskScheduler, WorkspaceRegistry } from "@pba/runtime";
import { Client, Connection, WorkflowExecutionAlreadyStartedError } from "@temporalio/client";
import { dispatchRun } from "./dispatch.ts";
import {
  type HandoffStatusSnapshot,
  type WorkbenchSettingsAdapter,
  type WorkbenchSettingsSnapshot,
  workbenchServer,
} from "./server.ts";

const schema = process.env.PBA_WORKBENCH_SCHEMA ?? "wb_local";
const queue = process.env.PBA_WORKBENCH_QUEUE ?? schema;
if (!queue.startsWith("wb_")) throw new Error("Use a dedicated workbench queue");
const store = createWorkbenchStore(process.env, schema);
await store.initialize();
const defaultWorkspaceId = process.env.PBA_WORKSPACE_ID ?? "00000000-0000-4000-8000-000000000001";
const runtime = new Runtime(store, defaultWorkspaceId, randomUUID);
const projectRoot = process.env.PBA_PROJECT_ROOT?.trim() || process.cwd();
const dataDir = process.env.PBA_DATA_DIR?.trim() || path.join(projectRoot, ".data");
const registry = new WorkspaceRegistry({ dataDir, defaultWorkspaceId });
const dispatchRuntimes = new Map<string, Runtime>([[defaultWorkspaceId, runtime]]);
function dispatchRuntimeFor(workspaceId: string): Runtime {
  let cached = dispatchRuntimes.get(workspaceId);
  if (!cached) {
    cached = new Runtime(store, workspaceId, randomUUID);
    dispatchRuntimes.set(workspaceId, cached);
  }
  return cached;
}
const localOrchestrator = process.env.PBA_ORCHESTRATOR === "local";
const connection = localOrchestrator
  ? null
  : await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233" });
const client = connection
  ? new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? "default" })
  : null;
const real = process.env.PBA_EXECUTION_MODE === "pi";
const envFile = process.env.PBA_PROJECT_ROOT ? path.join(process.env.PBA_PROJECT_ROOT, ".env") : null;
const bridgeFile =
  process.env.PBA_DESKTOP_BRIDGE_FILE ??
  (process.env.PBA_PROJECT_ROOT
    ? path.join(process.env.PBA_PROJECT_ROOT, ".data/desktop-bridge.json")
    : null);
let keyStorage: WorkbenchSettingsSnapshot["keyStorage"] = "env";

interface DesktopBridgeInfo {
  url: string;
  token: string;
}

async function readDesktopBridge(): Promise<DesktopBridgeInfo | null> {
  if (!bridgeFile) return null;
  try {
    const raw: unknown = JSON.parse(await readFile(bridgeFile, "utf8"));
    if (!raw || typeof raw !== "object") return null;
    const info = raw as Record<string, unknown>;
    if (typeof info.url !== "string" || typeof info.token !== "string") return null;
    const parsed = new URL(info.url);
    if (parsed.hostname !== "127.0.0.1" || parsed.protocol !== "http:") return null;
    return { url: info.url.replace(/\/+$/, ""), token: info.token };
  } catch {
    return null;
  }
}

async function loadApiKeyFromKeychain(): Promise<boolean> {
  const bridge = await readDesktopBridge();
  if (!bridge) return false;
  try {
    const response = await fetch(`${bridge.url}/secret/api-key`, {
      method: "GET",
      headers: { authorization: `Bearer ${bridge.token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return true;
    const data = (await response.json()) as {
      available?: boolean;
      configured?: boolean;
      apiKey?: string | null;
    };
    if (data.available && data.configured && typeof data.apiKey === "string" && data.apiKey.trim()) {
      process.env.PBA_MODEL_API_KEY = data.apiKey.trim();
      keyStorage = "keychain";
    }
    return true;
  } catch {
    // Fall back to .env when desktop bridge is unavailable.
    return false;
  }
}

async function saveApiKeyToKeychain(apiKey: string): Promise<boolean> {
  const bridge = await readDesktopBridge();
  if (!bridge) return false;
  try {
    const response = await fetch(`${bridge.url}/secret/api-key`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({ apiKey }),
      signal: AbortSignal.timeout(3000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

let keychainTimer: ReturnType<typeof setInterval> | null = null;
if (!(await loadApiKeyFromKeychain()) && bridgeFile) {
  let retries = 0;
  let checking = false;
  keychainTimer = setInterval(() => {
    if (checking) return;
    checking = true;
    retries++;
    void loadApiKeyFromKeychain()
      .then((reached) => {
        if ((reached || retries >= 30) && keychainTimer) {
          clearInterval(keychainTimer);
          keychainTimer = null;
        }
      })
      .finally(() => {
        checking = false;
      });
  }, 500);
  keychainTimer.unref();
}

function readSettings(): WorkbenchSettingsSnapshot {
  const key =
    process.env.PBA_MODEL_API_KEY?.trim() ||
    process.env.OPENAI_API_KEY?.trim() ||
    process.env.ANTHROPIC_API_KEY?.trim() ||
    "";
  const visionModelId = process.env.PBA_VISION_MODEL_ID?.trim() ?? "";
  return {
    mode: real ? "pi" : "mock",
    provider: process.env.PBA_MODEL_PROVIDER ?? (real ? "openai-compatible" : "mock"),
    modelId: real ? (process.env.PBA_MODEL_ID ?? "未配置") : "模拟模型",
    ...(visionModelId ? { visionModelId } : {}),
    baseUrl: process.env.PBA_MODEL_BASE_URL ?? "",
    keyConfigured: Boolean(key),
    keyStorage,
    maxRequests: Number(process.env.PBA_RUN_MAX_REQUESTS ?? 60),
    tokenBudget: Number(process.env.PBA_RUN_TOKEN_BUDGET ?? 2_000_000),
    browserMode: process.env.PBA_BROWSER_MODE ?? "desktop",
    allowModelCalls: process.env.PBA_ALLOW_MODEL_CALLS === "true",
    editable: Boolean(envFile),
  };
}

function upsertEnvLine(content: string, key: string, value: string): string {
  const lines = content ? content.split(/\r?\n/) : [];
  const prefix = `${key}=`;
  let replaced = false;
  const next = lines.map((line) => {
    if (line.startsWith(prefix)) {
      replaced = true;
      return `${prefix}${value}`;
    }
    return line;
  });
  if (!replaced) next.push(`${prefix}${value}`);
  return `${next.filter((l, i) => i < next.length - 1 || l !== "").join("\n")}\n`;
}

function removeEnvLine(content: string, key: string): string {
  if (!content) return "";
  const prefix = `${key}=`;
  const next = content.split(/\r?\n/).filter((line) => {
    const stripped = line.trimStart();
    return !stripped.startsWith(prefix) && !stripped.startsWith(`export ${prefix}`);
  });
  const trimmed = next.filter((l, i) => i < next.length - 1 || l !== "");
  return trimmed.length > 0 ? `${trimmed.join("\n")}\n` : "";
}

const settingsAdapter: WorkbenchSettingsAdapter = {
  read: readSettings,
  test: async () => {
    const current = readSettings();
    if (current.mode !== "pi")
      return { ok: true, status: 200, latencyMs: 0, message: "当前为模拟模式，无需外部模型连接" };
    if (!current.baseUrl) return { ok: false, status: null, latencyMs: 0, message: "未配置模型 Base URL" };
    const started = performance.now();
    try {
      const target = `${current.baseUrl.replace(/\/+$/, "")}/models`;
      const apiKey = process.env.PBA_MODEL_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim() || "";
      const response = await fetch(target, {
        method: "GET",
        headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(6000),
      });
      const latencyMs = Math.round(performance.now() - started);
      if (response.ok)
        return {
          ok: true,
          status: response.status,
          latencyMs,
          message: `模型网关连通正常（HTTP ${response.status}，${latencyMs}ms）`,
        };
      return {
        ok: false,
        status: response.status,
        latencyMs,
        message:
          response.status === 401 || response.status === 403
            ? `认证失败（HTTP ${response.status}），请检查 API Key`
            : `模型网关返回 HTTP ${response.status}（${latencyMs}ms）`,
      };
    } catch (error) {
      const latencyMs = Math.round(performance.now() - started);
      return {
        ok: false,
        status: null,
        latencyMs,
        message: `连接失败（${latencyMs}ms）：${error instanceof Error ? error.message : "network_error"}`,
      };
    }
  },
  ...(envFile
    ? {
        save: async (update) => {
          let content = "";
          let envExisted = false;
          try {
            content = await readFile(envFile, "utf8");
            envExisted = true;
          } catch {
            content = "";
          }
          if (update.modelId !== undefined) {
            process.env.PBA_MODEL_ID = update.modelId;
            content = upsertEnvLine(content, "PBA_MODEL_ID", update.modelId);
          }
          if (update.visionModelId !== undefined) {
            if (update.visionModelId) {
              process.env.PBA_VISION_MODEL_ID = update.visionModelId;
              content = upsertEnvLine(content, "PBA_VISION_MODEL_ID", update.visionModelId);
            } else {
              delete process.env.PBA_VISION_MODEL_ID;
              content = removeEnvLine(content, "PBA_VISION_MODEL_ID");
            }
          }
          if (update.baseUrl !== undefined) {
            process.env.PBA_MODEL_BASE_URL = update.baseUrl;
            content = upsertEnvLine(content, "PBA_MODEL_BASE_URL", update.baseUrl);
          }
          if (update.apiKey !== undefined) {
            process.env.PBA_MODEL_API_KEY = update.apiKey;
            if (await saveApiKeyToKeychain(update.apiKey)) {
              keyStorage = "keychain";
              content = removeEnvLine(content, "PBA_MODEL_API_KEY");
            } else {
              keyStorage = "env";
              content = upsertEnvLine(content, "PBA_MODEL_API_KEY", update.apiKey);
            }
          }
          if (update.maxRequests !== undefined) {
            process.env.PBA_RUN_MAX_REQUESTS = String(update.maxRequests);
            content = upsertEnvLine(content, "PBA_RUN_MAX_REQUESTS", String(update.maxRequests));
          }
          if (update.tokenBudget !== undefined) {
            process.env.PBA_RUN_TOKEN_BUDGET = String(update.tokenBudget);
            content = upsertEnvLine(content, "PBA_RUN_TOKEN_BUDGET", String(update.tokenBudget));
          }
          if (envExisted || content.length > 0) await writeFile(envFile, content, { mode: 0o600 });
          return readSettings();
        },
      }
    : {}),
};

async function gatewayHandoffStatus(sessionId: string, withImage: boolean): Promise<HandoffStatusSnapshot> {
  const port = Number(process.env.PBA_WORKBENCH_GATEWAY_PORT ?? 34101);
  const token = process.env.PBA_WORKBENCH_TOKEN ?? "";
  try {
    const response = await fetch(`http://127.0.0.1:${port}/handoff-status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ sessionId, withImage }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new RuntimeError("handoff_status_unavailable", 502);
    return (await response.json()) as HandoffStatusSnapshot;
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError("handoff_status_unavailable", 502);
  }
}

async function clearProfileData(profileId: string): Promise<{ ok: boolean; cleared: boolean }> {
  const bridge = await readDesktopBridge();
  if (!bridge) throw new RuntimeError("desktop_bridge_unavailable", 501);
  try {
    const response = await fetch(`${bridge.url}/profile/clear`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify({ profileId }),
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 409) throw new RuntimeError("profile_in_use", 409);
    if (response.status === 400) throw new RuntimeError("invalid_profile", 400);
    if (!response.ok) throw new RuntimeError("profile_clear_failed", 502);
    const data = (await response.json()) as { ok?: unknown; cleared?: unknown };
    return { ok: data.ok === true, cleared: data.cleared === true };
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError("desktop_bridge_unavailable", 501);
  }
}

const staticDir = process.env.PBA_WEB_STATIC_DIR?.trim();
const scheduler = new TaskScheduler({
  listWorkspaces: () => registry.list(),
  runtimeFor: (workspaceId) => dispatchRuntimeFor(workspaceId),
  onError: (error) => {
    emit("api", "scheduler.tick", "error", errorFields(error), newContext());
    console.warn("Workbench scheduler tick failed");
  },
});
const server = workbenchServer(
  runtime,
  {
    mode: real ? "pi" : "mock",
    name: real ? (process.env.PBA_MODEL_ID ?? "未配置") : "模拟模型",
  },
  settingsAdapter,
  gatewayHandoffStatus,
  {
    clearProfileData,
    registry,
    scheduler,
    ...(staticDir ? { staticDir } : {}),
  },
);
let busy = false;
const timer = client
  ? setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        for (const ws of await registry.list()) {
          const wsRuntime = dispatchRuntimeFor(ws.id);
          for (const item of await wsRuntime.pending()) {
            await dispatchRun(
              item,
              async (runId, trace) => {
                try {
                  await client.workflow.start("conversationRun", {
                    taskQueue: queue,
                    workflowId: `${schema}/${item.runId}`,
                    workflowIdReusePolicy: "REJECT_DUPLICATE",
                    args: [runId, trace],
                  });
                } catch (error) {
                  if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
                }
              },
              () => wsRuntime.delivered(item.id),
            );
          }
        }
      })()
        .catch((error: unknown) => {
          emit("api", "workflow.outbox.poll", "error", errorFields(error), newContext());
          console.warn("Workbench dispatch unavailable; outbox retained");
        })
        .finally(() => {
          busy = false;
        });
    }, 200)
  : null;
await server.listen({ host: "127.0.0.1", port: Number(process.env.PBA_WORKBENCH_API_PORT ?? 34100) });
scheduler.start();
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  if (keychainTimer) clearInterval(keychainTimer);
  if (timer) clearInterval(timer);
  await scheduler.stop();
  await server.close();
  if (connection) await connection.close();
  await store.close();
}
process.once("SIGTERM", () => {
  void close();
});
process.once("SIGINT", () => {
  void close();
});
