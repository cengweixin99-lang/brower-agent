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
import { type Runtime, terminal } from "@pba/runtime";
import { workbenchMock } from "./mock.ts";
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
) {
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
  async function post<T>(path: string, body: unknown, timeoutMs = 20000): Promise<T> {
    return span("worker", `gateway${path}`, correlation(body), async () => {
      const response = await fetch(`${gateway}${path}`, {
        method: "POST",
        headers: { ...traceHeaders(), authorization: `Bearer ${token}`, "content-type": "application/json" },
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
      const prior = await runtime.getExecution(runId);
      if (terminal(prior.run.status)) return "end";
      if (prior.run.status === "suspended") return { retryAfterMs: 1500 };
      const retryAt = prior.run.modelRecovery?.retryAt;
      if (prior.run.status === "running" && retryAt && retryAt > Date.now())
        return { retryAfterMs: retryAt - Date.now() };
      const recovering = (retry || !!retryAt) && prior.run.status === "running";
      const e = recovering
        ? await post<Execution | null>("/recover", { runId, epoch: prior.run.epoch })
        : await runtime.start(runId);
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
        void runtime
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
        await durable(() => post("/acquire", { runId, epoch: e.run.epoch }));
        const view = await durable(() => runtime.view(e.run.conversationId));
        const pending = await durable(() => runtime.permissions.pending(runId));
        const continuation = pending
          ? {
              action: pending,
              receipt: await durable(async () => {
                const receipt = await post<ToolReceipt>(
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
        const limit = configured?.limit ?? budgetLimitMicros;
        // The launcher injects real transport and an explicit budget; fixtures remain opt-in.
        const pricing: PriceSchedule = configured?.pricing ?? {
          provider: model.model.provider,
          model: model.model.id,
          version: "mock-v1",
          currency: "TEST",
          rates: { input: 1_000_000, output: 2_000_000, cacheRead: 250_000, cacheWrite: 1_000_000 },
        };
        await durable(() => runtime.billing.configure(runId, e.run.epoch, pricing.currency, limit));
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
                  runtime.recovery.modelFailure(
                    runId,
                    e.run.epoch,
                    failed.id,
                    retryableModelFailure(detail),
                    notice,
                    detail.retryAfterMs,
                    configured?.maxRequests,
                  ),
                );
              else {
                await durable(() => runtime.pauseModel(runId, e.run.epoch, notice));
                modelRetryAt = null;
              }
            },
            preview: (text) => preview?.update(text),
            memory: {
              load: () => durable(() => runtime.memory.load(runId)),
              save: (summary, version) =>
                durable(() => runtime.memory.save(runId, e.run.epoch, summary, version)),
              status: (phase) => durable(() => runtime.memory.status(runId, e.run.epoch, phase)),
              sources: () => durable(() => runtime.memory.sources(runId)),
              read: (id, offset, limit) => durable(() => runtime.memory.read(runId, id, offset, limit)),
              search: (query) => durable(() => runtime.memory.search(runId, query)),
              pause: (message) => durable(() => runtime.pauseContext(runId, e.run.epoch, message)),
            },
            checkReading: (summary) => durable(() => runtime.checkReading(runId, summary)),
            reading: () => durable(() => runtime.reading(runId)),
            remainingRequests: () =>
              durable(() => runtime.billing.remainingRequests(runId, e.run.epoch, configured?.maxRequests)),
            inputAllowance: () =>
              durable(() =>
                runtime.billing.inputAllowance(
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
                const id = runtime.newId();
                return span("worker", "model.reserve", { modelCallId: id }, async () => {
                  if (metrics) emit("worker", "model.context.prepared", "info", { attributes: metrics });
                  try {
                    return await durable(() =>
                      runtime.billing.reserve(
                        id,
                        runId,
                        e.run.epoch,
                        request,
                        pricing,
                        limit,
                        configured?.maxRequests,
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
                  durable(() => runtime.billing.dispatch(id, runId, e.run.epoch)),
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
                  durable(() => runtime.billing.settle(id, runId, usage, reason)),
                );
                if (completedCalls.delete(id)) {
                  await durable(() => runtime.recovery.modelSucceeded(runId, e.run.epoch));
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
                  durable(() => runtime.billing.cancel(id, runId)),
                ),
            },
            sessionKey: e.run.conversationId,
            observe: async () => {
              const page = await durable(() => post<PageState>("/observe", { runId, epoch: e.run.epoch }));
              const scope = context();
              if (scope) scope.observationId = page.id;
              return page;
            },
            captureScreenshot: (options?: { annotate?: boolean }) =>
              durable(() =>
                post<{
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
              durable(() => post<Progress>("/chat-plan", { runId, epoch: e.run.epoch, questions })),
            act: (toolCallId, action) =>
              span(
                "worker",
                "tool.browser",
                { ...tools.get(toolReference(toolCallId))?.scope, toolCallId: toolReference(toolCallId) },
                () =>
                  durable(async () => {
                    const receipt = await post<ToolReceipt>(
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
                  await runtime.checkpoint(runId, e.run.epoch, messages);
                  await boundary("after_checkpoint", runId, messages.at(-1));
                }),
              ),
            pauseExecution: (reason, prompt) =>
              durable(() => runtime.pauseExecution(runId, e.run.epoch, prompt, reason)),
            requestInput: async (prompt) => {
              await durable(() => post("/request-input", { runId, epoch: e.run.epoch, prompt }));
            },
            handoff: async (prompt) => {
              await durable(() => post("/handoff", { runId, epoch: e.run.epoch, prompt }));
            },
          },
          e.run.goal,
          view.messages.filter((m) => m.runId !== runId).map((m) => ({ role: m.role, text: m.text })),
          abort.signal,
          await durable(() => runtime.context(runId)),
          continuation,
          recovering || e.run.restoreCheckpoint
            ? await durable(() => runtime.recovery.checkpoint(runId))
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
      await post("/complete", {
        runId,
        epoch: e.run.epoch,
        status: error ? "failed" : "completed",
        summary,
        error,
      });
      const final = (await runtime.getExecution(runId)).run;
      emit("worker", "run.result", final.status === "failed" ? "error" : "info", {
        attributes: { outcome: final.status, reason: final.reason ?? "" },
      });
      return terminal(final.status) ? "end" : "queued";
    });
  };
}
