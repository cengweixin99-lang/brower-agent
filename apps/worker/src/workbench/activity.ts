import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  createWorkbenchModel,
  type ModelFailure,
  modelFailureNotice,
  retryableModelFailure,
} from "@pba/agent/provider";
import { runWorkbenchPi } from "@pba/agent/workbench";
import {
  BudgetAdmissionError,
  type Execution,
  type PageState,
  type PriceSchedule,
  type Progress,
  RuntimeError,
  type ToolReceipt,
} from "@pba/contracts/workbench";
import {
  type Context,
  context,
  correlation,
  emit,
  errorFields,
  newContext,
  span,
  toolReference,
  traceHeaders,
} from "@pba/diagnostics";
import { Runtime, terminal, type WorkspaceRegistry } from "@pba/runtime";
import { workbenchMock } from "./mock.ts";
import { readLiveRunBudget } from "./model.ts";
import { previewPublisher } from "./preview.ts";
export interface ExecutionModel {
  create: () => Parameters<typeof runWorkbenchPi>[0];
  pricing: PriceSchedule;
  limit: number;
  maxRequests: number;
}
export type ExecutionBoundary = (stage: string, runId: string, detail: unknown) => Promise<void>;
export type ExecutionResult = "queued" | "end" | { retryAfterMs: number };

export async function syncApiKeyFromKeychain(
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  const bridgeFile =
    env.PBA_DESKTOP_BRIDGE_FILE ??
    (env.PBA_PROJECT_ROOT ? path.join(env.PBA_PROJECT_ROOT, ".data/desktop-bridge.json") : null);
  if (!bridgeFile) return false;
  try {
    const raw: unknown = JSON.parse(await readFile(bridgeFile, "utf8"));
    if (!raw || typeof raw !== "object") return false;
    const info = raw as Record<string, unknown>;
    if (typeof info.url !== "string" || typeof info.token !== "string") return false;
    const parsed = new URL(info.url);
    if (parsed.hostname !== "127.0.0.1" || parsed.protocol !== "http:") return false;
    const response = await fetch(`${info.url.replace(/\/+$/, "")}/secret/api-key`, {
      method: "GET",
      headers: { authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return false;
    const data = (await response.json()) as {
      available?: boolean;
      configured?: boolean;
      apiKey?: string | null;
    };
    const next =
      data.available && data.configured && typeof data.apiKey === "string" ? data.apiKey.trim() : "";
    if (!next) return false;
    const changed = env.PBA_MODEL_API_KEY?.trim() !== next;
    env.PBA_MODEL_API_KEY = next;
    return changed;
  } catch {
    return false;
  }
}

export interface ExecutionWorkspaceOptions {
  registry?: WorkspaceRegistry;
  resolveRuntime?: (runId: string) => Promise<Runtime>;
}

export function createExecution(
  runtime: Runtime,
  gateway: string,
  token: string,
  origin: string,
  boundary: ExecutionBoundary = async () => {},
  budgetLimitMicros = 1_000_000,
  chatPath = "/chat",
  configured?: ExecutionModel,
  previewUrl?: string,
  workspaceOptions?: ExecutionWorkspaceOptions,
) {
  const runtimeCache = new Map<string, Runtime>([[runtime.workspaceId, runtime]]);
  const runWorkspaceCache = new Map<string, string>();

  function runtimeForWorkspace(workspaceId: string): Runtime {
    let cached = runtimeCache.get(workspaceId);
    if (!cached) {
      cached = new Runtime(runtime.store, workspaceId, runtime.newId, runtime.maxConcurrentRuns);
      runtimeCache.set(workspaceId, cached);
    }
    return cached;
  }

  async function resolveRuntime(runId: string): Promise<Runtime> {
    if (workspaceOptions?.resolveRuntime) return workspaceOptions.resolveRuntime(runId);
    const registry = workspaceOptions?.registry;
    if (!registry) return runtime;
    const cachedWorkspace = runWorkspaceCache.get(runId);
    if (cachedWorkspace) {
      const target = runtimeForWorkspace(cachedWorkspace);
      try {
        await target.getExecution(runId);
        return target;
      } catch (error) {
        if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
        runWorkspaceCache.delete(runId);
      }
    }
    try {
      await runtime.getExecution(runId);
      runWorkspaceCache.set(runId, runtime.workspaceId);
      return runtime;
    } catch (error) {
      if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
    }
    for (const workspace of await registry.list()) {
      if (workspace.id === runtime.workspaceId) continue;
      const candidate = runtimeForWorkspace(workspace.id);
      try {
        await candidate.getExecution(runId);
        runWorkspaceCache.set(runId, workspace.id);
        return candidate;
      } catch (error) {
        if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
      }
    }
    return runtime;
  }

  const initialApiKey = process.env.PBA_MODEL_API_KEY?.trim() ?? "";
  let refreshedModel: { apiKey: string; model: ReturnType<typeof createWorkbenchModel> } | undefined;
  async function resolveRunModel(): Promise<Parameters<typeof runWorkbenchPi>[0]> {
    if (!configured) return workbenchMock(origin, chatPath);
    if (process.env.PBA_EXECUTION_MODE === "pi") {
      await syncApiKeyFromKeychain(process.env);
      const currentKey = process.env.PBA_MODEL_API_KEY?.trim() ?? "";
      if (currentKey && currentKey !== initialApiKey) {
        if (refreshedModel?.apiKey !== currentKey) {
          try {
            refreshedModel = { apiKey: currentKey, model: createWorkbenchModel(process.env) };
          } catch {
            // Fall back to the configured startup model if dynamic refresh fails.
          }
        }
        if (refreshedModel?.apiKey === currentKey) return refreshedModel.model;
      }
    }
    return configured.create();
  }
  async function post<T>(path: string, body: unknown, timeoutMs = 20000, workspaceId?: string): Promise<T> {
    return span("worker", `gateway${path}`, correlation(body), async () => {
      const response = await fetch(`${gateway}${path}`, {
        method: "POST",
        headers: {
          ...traceHeaders(),
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(workspaceId ? { "x-pba-workspace-id": workspaceId } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        if (response.status < 500) {
          const body = (await response.json()) as { error?: string };
          throw new RuntimeError(body.error ?? `gateway_${response.status}`, response.status);
        }
        throw new Error(`gateway_${response.status}`);
      }
      return (await response.json()) as T;
    });
  }
  return async function executeRun(
    runId: string,
    signal: AbortSignal,
    retry = false,
  ): Promise<ExecutionResult> {
    return span("worker", "run.attempt", { runId }, async () => {
      const activeRuntime = await resolveRuntime(runId);
      const wsId = activeRuntime.workspaceId;
      const gatewayPost = <T>(endpoint: string, body: unknown, timeoutMs = 20000): Promise<T> =>
        post<T>(endpoint, body, timeoutMs, wsId);
      const workspaceFiles = workspaceOptions?.registry
        ? await workspaceOptions.registry.files(wsId).catch(() => null)
        : null;
      const prior = await activeRuntime.getExecution(runId);
      if (terminal(prior.run.status)) return "end";
      if (prior.run.status === "suspended") return { retryAfterMs: 1500 };
      const retryAt = prior.run.modelRecovery?.retryAt;
      if (prior.run.status === "running" && retryAt && retryAt > Date.now())
        return { retryAfterMs: retryAt - Date.now() };
      const recovering = (retry || !!retryAt) && prior.run.status === "running";
      const e = recovering
        ? await gatewayPost<Execution | null>("/recover", { runId, epoch: prior.run.epoch })
        : await activeRuntime.start(runId);
      if (!e) return "queued";
      const scope = context();
      if (scope) {
        scope.epoch = e.run.epoch;
        scope.sessionId = e.session.id;
      }
      emit("worker", "run.recovery", "info", { attributes: { retry: recovering } });
      const modelCalls = new Map<string, { scope: Context; provider: Context; start: number }>();
      const tools = new Map<string, { scope: Context; start: number }>();
      const preview = previewUrl ? previewPublisher(previewUrl, token, runId, e.run.epoch) : undefined;
      const abort = new AbortController();
      const cancel = () => abort.abort();
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      let checking = false;
      const timer = setInterval(() => {
        if (checking) return;
        checking = true;
        void activeRuntime
          .assertCurrent(runId, e.run.epoch)
          .catch((cause: unknown) => {
            if (!(cause instanceof RuntimeError && cause.message === "execution_revoked"))
              infrastructureFailure = cause;
            abort.abort();
          })
          .finally(() => {
            checking = false;
          });
      }, 100);
      let summary = "";
      let error: string | null = null;
      let infrastructureFailure: unknown;
      let failedCall: { id: string; detail: ModelFailure } | undefined;
      let modelRetryAt: number | null | undefined;
      const completedCalls = new Set<string>();
      const durable = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          return await work();
        } catch (cause) {
          if (!(cause instanceof RuntimeError)) infrastructureFailure = cause;
          throw cause;
        }
      };
      try {
        await durable(() => gatewayPost("/acquire", { runId, epoch: e.run.epoch }));
        const view = await durable(() => activeRuntime.view(e.run.conversationId));
        const pending = await durable(() => activeRuntime.permissions.pending(runId));
        const continuation = pending
          ? {
              action: pending,
              receipt: await durable(async () => {
                const receipt = await gatewayPost<ToolReceipt>(
                  "/resume-action",
                  {
                    runId,
                    epoch: e.run.epoch,
                    actionId: pending.id,
                  },
                  pending.request.type === "fill_section"
                    ? 120000
                    : ["navigate", "read_page"].includes(pending.request.type)
                      ? 90000
                      : 20000,
                );
                if (receipt.state === "done") await boundary("after_receipt", runId, pending.request);
                return receipt;
              }),
            }
          : undefined;
        const model = await resolveRunModel();
        const liveBudget = configured
          ? await readLiveRunBudget(process.env, {
              limit: configured.limit,
              maxRequests: configured.maxRequests,
            })
          : null;
        const existingBudget = await durable(() => activeRuntime.tx((tx) => tx.get("budgets", runId)));
        const limit = existingBudget?.limitMicros ?? liveBudget?.limit ?? budgetLimitMicros;
        const maxRequests = liveBudget?.maxRequests ?? configured?.maxRequests;
        // The launcher injects real transport and an explicit budget; fixtures remain opt-in.
        const pricing: PriceSchedule = configured?.pricing ?? {
          provider: model.model.provider,
          model: model.model.id,
          version: "mock-v1",
          currency: "TEST",
          rates: { input: 1_000_000, output: 2_000_000, cacheRead: 250_000, cacheWrite: 1_000_000 },
        };
        await durable(() => activeRuntime.billing.configure(runId, e.run.epoch, pricing.currency, limit));
        const sessionFiles = workspaceFiles ? workspaceFiles.forConversation(e.run.conversationId) : null;
        summary = await runWorkbenchPi(
          model,
          {
            modelFailure: async (failure) => {
              const failed = failedCall;
              const detail = failed?.detail ?? failure;
              const notice = modelFailureNotice(detail).replace(
                "请排查后显式返回控制",
                "无需操作浏览器；请稍后重试或检查模型配置后继续",
              );
              if (failed)
                modelRetryAt = await durable(() =>
                  activeRuntime.recovery.modelFailure(
                    runId,
                    e.run.epoch,
                    failed.id,
                    retryableModelFailure(detail),
                    notice,
                    detail.retryAfterMs,
                    maxRequests,
                  ),
                );
              else {
                await durable(() => activeRuntime.pauseModel(runId, e.run.epoch, notice));
                modelRetryAt = null;
              }
            },
            preview: (text) => preview?.update(text),
            ...(sessionFiles
              ? {
                  attachments: async () => {
                    const items = await sessionFiles.listAttachments();
                    return items.map((item) => ({
                      id: item.id,
                      name: item.name,
                      mimeType: item.mimeType,
                      size: item.size,
                      excerpt: item.extractedText,
                    }));
                  },
                  sessionFiles: async () => {
                    const entries = await sessionFiles.listFiles();
                    return entries.map((entry) => ({
                      path: entry.path,
                      name: entry.name,
                      size: entry.size,
                      kind: entry.kind,
                    }));
                  },
                  writeWorkspaceFile: async (filePath: string, content: string) => {
                    const written = await sessionFiles.writeArtifact(filePath, content);
                    emit("worker", "workspace.file_written", "info", {
                      attributes: { bytes: written.size, action: "write_workspace_file" },
                    });
                    return { path: written.path, size: written.size };
                  },
                  listWorkspaceFiles: async (subdir?: string) => {
                    const entries = await sessionFiles.listFiles(subdir);
                    return entries.map((entry) => ({
                      path: entry.path,
                      name: entry.name,
                      size: entry.size,
                      kind: entry.kind,
                    }));
                  },
                  readWorkspaceFile: (filePath: string, offset?: number, limit?: number) =>
                    sessionFiles.readTextFile(filePath, offset, limit),
                }
              : {}),
            memory: {
              load: () => durable(() => activeRuntime.memory.load(runId)),
              save: (summary, version) =>
                durable(() => activeRuntime.memory.save(runId, e.run.epoch, summary, version)),
              status: (phase) => durable(() => activeRuntime.memory.status(runId, e.run.epoch, phase)),
              sources: () => durable(() => activeRuntime.memory.sources(runId)),
              read: (id, offset, limit) => durable(() => activeRuntime.memory.read(runId, id, offset, limit)),
              search: (query) => durable(() => activeRuntime.memory.search(runId, query)),
              pause: (message) => durable(() => activeRuntime.pauseContext(runId, e.run.epoch, message)),
            },
            checkReading: (summary) => durable(() => activeRuntime.checkReading(runId, summary)),
            reading: () => durable(() => activeRuntime.reading(runId)),
            remainingRequests: () =>
              durable(() => activeRuntime.billing.remainingRequests(runId, e.run.epoch, maxRequests)),
            inputAllowance: () =>
              durable(() =>
                activeRuntime.billing.inputAllowance(
                  runId,
                  e.run.epoch,
                  pricing,
                  Math.min(model.model.maxTokens, 4096),
                ),
              ),
            diagnostic: (event) => {
              if (event.stage === "budget.observed" || event.stage === "tool.blocked") {
                emit("worker", `agent.${event.stage}`, "info", {
                  attributes: {
                    ...(event.remainingRequests === undefined
                      ? {}
                      : { remainingRequests: event.remainingRequests }),
                    ...(event.reason === undefined ? {} : { reason: event.reason }),
                  },
                });
                return;
              }
              if (event.stage === "context.prepared") {
                const scope = context();
                if (scope && event.observationId) scope.observationId = event.observationId;
                emit("worker", event.stage, "info", {
                  attributes: {
                    characters: event.characters ?? 0,
                    elements: event.elements ?? 0,
                    truncated: event.truncated === true,
                    estimatedTokens: event.estimatedTokens ?? 0,
                    inputLimit: event.inputLimit ?? 0,
                    summaryVersion: event.summaryVersion ?? 0,
                  },
                });
                return;
              }
              const id = toolReference(event.toolCallId ?? "");
              if (event.stage === "tool.started") {
                const tool = {
                  scope: newContext({ ...context(), toolCallId: id }),
                  start: performance.now(),
                };
                tools.set(id, tool);
                emit(
                  "worker",
                  "agent.tool",
                  "started",
                  { attributes: { action: event.tool ?? "" } },
                  tool.scope,
                );
              } else {
                const tool = tools.get(id);
                if (tool) {
                  emit(
                    "worker",
                    "agent.tool",
                    event.waiting ? "info" : event.isError ? "error" : "ok",
                    {
                      durationMs: Math.round(performance.now() - tool.start),
                      attributes: {
                        action: event.tool ?? "",
                        isError: event.isError === true,
                        ...(event.waiting ? { outcome: "waiting" } : {}),
                      },
                    },
                    tool.scope,
                  );
                  tools.delete(id);
                }
              }
            },
            calls: {
              diagnostic: (id, event) => {
                if (event.phase === "failed" && event.code)
                  failedCall = { id, detail: { ...event, code: event.code } };
                if (event.phase === "completed") completedCalls.add(id);
                const call = modelCalls.get(id);
                if (!call) return;
                const metric = event.phase === "first_event" || event.phase === "first_output";
                emit(
                  "worker",
                  metric ? `model.${event.phase}` : "model.provider",
                  event.phase === "started"
                    ? "started"
                    : metric || event.phase === "cancelled"
                      ? "info"
                      : event.phase === "completed"
                        ? "ok"
                        : "error",
                  {
                    ...(event.phase === "started" || metric ? {} : { durationMs: event.elapsedMs }),
                    ...(event.code && !metric ? errorFields(new Error(event.code)) : {}),
                    attributes: {
                      ...(event.phase === "first_event"
                        ? { firstEventMs: event.elapsedMs }
                        : event.phase === "first_output"
                          ? { firstOutputMs: event.elapsedMs }
                          : {}),
                      ...(event.phase === "cancelled"
                        ? { reason: "cancelled" }
                        : event.providerCategory
                          ? { reason: "provider_error" }
                          : {}),
                      ...(event.providerCategory ? { providerCategory: event.providerCategory } : {}),
                      ...(event.responseStatus === undefined ? {} : { responseStatus: event.responseStatus }),
                      ...(event.networkCode ? { networkCode: event.networkCode } : {}),
                      ...(event.failureStage ? { failureStage: event.failureStage } : {}),
                      ...(event.streamReason ? { streamReason: event.streamReason } : {}),
                      ...(event.retryAfterMs === undefined ? {} : { waitMs: event.retryAfterMs }),
                    },
                  },
                  call.provider,
                );
              },
              reserve: (request, metrics) => {
                // Give even rejected attempts their own identity, never the previous call's ID.
                const id = activeRuntime.newId();
                return span("worker", "model.reserve", { modelCallId: id }, async () => {
                  if (metrics) emit("worker", "model.context.prepared", "info", { attributes: metrics });
                  try {
                    return await durable(() =>
                      activeRuntime.billing.reserve(
                        id,
                        runId,
                        e.run.epoch,
                        request,
                        pricing,
                        limit,
                        maxRequests,
                      ),
                    );
                  } catch (cause) {
                    if (cause instanceof BudgetAdmissionError)
                      emit("worker", "model.admission.rejected", "info", { attributes: cause.admission });
                    throw cause;
                  }
                });
              },
              dispatch: async (id) => {
                await span("worker", "model.dispatch", { modelCallId: id }, () =>
                  durable(() => activeRuntime.billing.dispatch(id, runId, e.run.epoch)),
                );
                const parent = context();
                if (parent) parent.modelCallId = id;
                const scope = newContext({ ...parent, modelCallId: id });
                const call = { scope, provider: newContext(scope), start: performance.now() };
                modelCalls.set(id, call);
                emit("worker", "model.request", "started", {}, call.scope);
              },
              settle: async (id, usage, reason) => {
                await span("worker", "model.settle", { modelCallId: id }, () =>
                  durable(() => activeRuntime.billing.settle(id, runId, usage, reason)),
                );
                if (completedCalls.delete(id)) {
                  await durable(() => activeRuntime.recovery.modelSucceeded(runId, e.run.epoch));
                  failedCall = undefined;
                }
                const call = modelCalls.get(id);
                if (call) {
                  emit(
                    "worker",
                    "model.request",
                    usage ? "ok" : "error",
                    {
                      durationMs: Math.round(performance.now() - call.start),
                      ...(!usage ? { errorCode: "model_usage_unknown" } : {}),
                      attributes: {
                        ...(usage
                          ? {
                              inputTokens: usage.input,
                              outputTokens: usage.output,
                              cacheRead: usage.cacheRead,
                              cacheWrite: usage.cacheWrite,
                            }
                          : {}),
                        reason: reason ?? "",
                      },
                    },
                    call.scope,
                  );
                  modelCalls.delete(id);
                }
              },
              cancel: (id) =>
                span("worker", "model.cancel", { modelCallId: id }, () =>
                  durable(() => activeRuntime.billing.cancel(id, runId)),
                ),
            },
            sessionKey: e.run.conversationId,
            observe: async () => {
              const page = await durable(() =>
                gatewayPost<PageState>("/observe", { runId, epoch: e.run.epoch }),
              );
              const scope = context();
              if (scope) scope.observationId = page.id;
              return page;
            },
            captureScreenshot: (options?: { annotate?: boolean }) =>
              durable(() =>
                gatewayPost<{
                  data: string;
                  mimeType: "image/jpeg";
                  url: string;
                  title: string;
                  annotations?: { index: number; elementId: string; role: string; name: string }[];
                }>("/screenshot", {
                  runId,
                  epoch: e.run.epoch,
                  ...(options?.annotate === true ? { annotate: true } : {}),
                }),
              ),
            plan: (questions) =>
              durable(() => gatewayPost<Progress>("/chat-plan", { runId, epoch: e.run.epoch, questions })),
            act: (toolCallId, action) =>
              span(
                "worker",
                "tool.browser",
                { ...tools.get(toolReference(toolCallId))?.scope, toolCallId: toolReference(toolCallId) },
                () =>
                  durable(async () => {
                    const receipt = await gatewayPost<ToolReceipt>(
                      "/action",
                      {
                        runId,
                        epoch: e.run.epoch,
                        toolCallId,
                        action,
                      },
                      action.type === "fill_section"
                        ? 120000
                        : ["navigate", "read_page"].includes(action.type)
                          ? 90000
                          : 20000,
                    );
                    if (receipt.state === "done") await boundary("after_receipt", runId, action);
                    return receipt;
                  }),
              ),
            checkpoint: (messages) =>
              span("worker", "checkpoint.persist", {}, () =>
                durable(async () => {
                  await boundary("before_checkpoint", runId, messages.at(-1));
                  abort.signal.throwIfAborted();
                  await activeRuntime.checkpoint(runId, e.run.epoch, messages);
                  await boundary("after_checkpoint", runId, messages.at(-1));
                }),
              ),
            pauseExecution: (reason, prompt) =>
              durable(() => activeRuntime.pauseExecution(runId, e.run.epoch, prompt, reason)),
            requestInput: async (prompt, inputOptions) => {
              await durable(() =>
                gatewayPost("/request-input", {
                  runId,
                  epoch: e.run.epoch,
                  prompt,
                  ...(inputOptions?.options ? { options: inputOptions.options } : {}),
                  ...(inputOptions?.multiSelect ? { multiSelect: true } : {}),
                }),
              );
            },
            handoff: async (prompt) => {
              await durable(() => gatewayPost("/handoff", { runId, epoch: e.run.epoch, prompt }));
            },
          },
          e.run.goal,
          view.messages.filter((m) => m.runId !== runId).map((m) => ({ role: m.role, text: m.text })),
          abort.signal,
          await durable(() => activeRuntime.context(runId)),
          continuation,
          recovering || e.run.restoreCheckpoint
            ? await durable(() => activeRuntime.recovery.checkpoint(runId))
            : undefined,
        );
      } catch (cause) {
        const waiting =
          cause instanceof Error &&
          ["action_suspended", "input_suspended", "handoff_suspended", "execution_revoked"].includes(
            cause.message,
          );
        emit("worker", "run.execution", waiting || abort.signal.aborted ? "info" : "error", {
          ...errorFields(cause),
          attributes: { outcome: waiting ? "waiting" : "failed" },
        });
        error = cause instanceof Error ? cause.message : "execution_failed";
        summary = abort.signal.aborted
          ? "本轮已停止，当前网页保留，可继续发送需求。"
          : "本轮执行失败，当前网页保留，可继续发送需求。";
      } finally {
        await preview?.close();
        clearInterval(timer);
        signal.removeEventListener("abort", cancel);
      }
      // A failed transport/storage barrier is not a task failure. Temporal retries
      // via the gateway fence and ledger. Cancellation never commits a final answer.
      signal.throwIfAborted();
      if (infrastructureFailure) throw infrastructureFailure;
      if (modelRetryAt !== undefined) {
        emit("worker", "model.recovery", "info", {
          attributes: {
            retry: modelRetryAt !== null,
            waitMs: modelRetryAt === null ? 0 : Math.max(0, modelRetryAt - Date.now()),
          },
        });
        return modelRetryAt === null ? "queued" : { retryAfterMs: Math.max(0, modelRetryAt - Date.now()) };
      }
      if (abort.signal.aborted) {
        emit("worker", "run.yield", "info", { attributes: { outcome: "waiting", reason: "cancelled" } });
        return "queued";
      }
      // Acquisition may reach the native bridge even if its response is lost.
      // Never release the durable lease until the gateway confirms quiescence.
      await boundary("before_complete", runId, null);
      await gatewayPost("/complete", {
        runId,
        epoch: e.run.epoch,
        status: error ? "failed" : "completed",
        summary,
        error,
      });
      const final = (await activeRuntime.getExecution(runId)).run;
      emit("worker", "run.result", final.status === "failed" ? "error" : "info", {
        attributes: { outcome: final.status, reason: final.reason ?? "" },
      });
      return terminal(final.status) ? "end" : "queued";
    });
  };
}
