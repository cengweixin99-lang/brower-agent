import { randomUUID } from "node:crypto";
import { type HandoffPageStatus, SearchVerificationError } from "@pba/browser/workbench";
import {
  type Action,
  type Execution,
  parseAction,
  parseInputOptions,
  parseQuestions,
  RuntimeError,
  readOnlyAction,
  record,
  type ToolReceipt,
  text,
  uuid,
} from "@pba/contracts/workbench";
import { context, emit, errorFields, newContext, span, toolReference } from "@pba/diagnostics";
import { traceHttp } from "@pba/diagnostics/http";
import { workbenchPermission } from "@pba/policy/workbench";
import { Runtime, type WorkspaceRegistry } from "@pba/runtime";
import Fastify from "fastify";
import { fillSection, loadUpload, refreshForm } from "./form-execution.ts";
import type { WorkspacePages } from "./pages.ts";
import { Reconnect } from "./reconnect.ts";

export type GatewayBoundary = (stage: "after_effect" | "after_settlement", action: Action) => Promise<void>;

const QUARANTINE_ACTION_TYPES = new Set<Action["request"]["type"]>([
  "submit_application",
  "upload_file",
  "chat_send",
]);

/**
 * High-impact, approval-gated, or externally irreversible actions must quarantine
 * the workspace when dispatched without a reliable receipt. Ordinary L0/L1 UI
 * interactions (e.g. clicking a link or toggling a custom radio/checkbox) can
 * settle as recoverable `failed_with_effect` so the agent can observe and adapt.
 */
export function requiresQuarantine(action: Pick<Action, "request" | "permission">): boolean {
  if (QUARANTINE_ACTION_TYPES.has(action.request.type)) return true;
  if (!action.permission) return true;
  if (action.permission.decision !== "allow") return true;
  return action.permission.level === "L2" || action.permission.level === "L3";
}

const originOf = (value: string): string | null => {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

export interface GatewayServerOptions {
  registry?: WorkspaceRegistry;
}

export function gatewayServer(
  runtime: Runtime,
  pages: WorkspacePages,
  token: string,
  boundary: GatewayBoundary = async () => {},
  options?: GatewayServerOptions,
) {
  const server = Fastify({ logger: false });
  traceHttp(server, "gateway", true);
  // Per-session serial lanes keep actions & releases ordered within one browser
  // workspace while allowing distinct conversations to run in parallel.
  const lanes = new Map<string, Promise<unknown>>();
  const activeLanes = new Map<string, number>();
  const serialFor = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const scope = context();
    const queued = performance.now();
    const prev = lanes.get(key) ?? Promise.resolve();
    const run = async () => {
      if (scope)
        emit(
          "gateway",
          "queue.wait",
          "info",
          { attributes: { waitMs: Math.round(performance.now() - queued) } },
          scope,
        );
      activeLanes.set(key, (activeLanes.get(key) ?? 0) + 1);
      try {
        return await work();
      } finally {
        const count = (activeLanes.get(key) ?? 1) - 1;
        if (count <= 0) activeLanes.delete(key);
        else activeLanes.set(key, count);
      }
    };
    const next = prev.then(run, run);
    const tracked = next.catch(() => {});
    lanes.set(key, tracked);
    void tracked.finally(() => {
      if (lanes.get(key) === tracked) lanes.delete(key);
    });
    return next;
  };
  const registry = options?.registry;
  const runtimeCache = new Map<string, Runtime>([[runtime.workspaceId, runtime]]);
  const runWorkspaceCache = new Map<string, string>();
  const defaultReconnect = new Reconnect(
    runtime,
    pages,
    (sessionId) => activeLanes.has(sessionId),
    (sessionId, work) => serialFor(sessionId, work),
  );
  const reconnectCache = new Map<string, Reconnect>([[runtime.workspaceId, defaultReconnect]]);
  const runtimeForWorkspace = (workspaceId: string): Runtime => {
    let cached = runtimeCache.get(workspaceId);
    if (!cached) {
      cached = new Runtime(runtime.store, workspaceId, runtime.newId, runtime.maxConcurrentRuns);
      runtimeCache.set(workspaceId, cached);
    }
    return cached;
  };
  const reconnectFor = (targetRuntime: Runtime): Reconnect => {
    let cached = reconnectCache.get(targetRuntime.workspaceId);
    if (!cached) {
      cached = new Reconnect(
        targetRuntime,
        pages,
        (sessionId) => activeLanes.has(sessionId),
        (sessionId, work) => serialFor(sessionId, work),
      );
      reconnectCache.set(targetRuntime.workspaceId, cached);
    }
    return cached;
  };
  const allWorkspaceRuntimes = async (): Promise<Runtime[]> => {
    if (!registry) return [runtime];
    const workspaces = await registry.list();
    return workspaces.map((workspace) => runtimeForWorkspace(workspace.id));
  };
  const workspaceHint = (headers: Record<string, unknown>): string | undefined => {
    const raw = headers["x-pba-workspace-id"];
    return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
  };
  const resolveRuntime = async (runId: string, hint?: string): Promise<Runtime> => {
    if (!registry) return runtime;
    if (hint) {
      if (hint === runtime.workspaceId) return runtime;
      if (await registry.get(hint)) {
        runWorkspaceCache.set(runId, hint);
        return runtimeForWorkspace(hint);
      }
    }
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
  };
  const sessionLane = async (activeRuntime: Runtime, runId: string): Promise<string> =>
    (await activeRuntime.getExecution(runId)).session.id;
  let reconciling = false;
  let lastSync = 0;
  const apply = (e: Execution, mode: Parameters<WorkspacePages["control"]>[1]) => pages.control(e, mode);
  const reconcile = async () => {
    const targets = await allWorkspaceRuntimes();
    if (Date.now() - lastSync > 2000) {
      for (const target of targets) {
        await reconnectFor(target).sync();
      }
      lastSync = Date.now();
    }
    for (const target of targets) {
      if (await target.reconciliationPending())
        await span("gateway", "control.reconcile", {}, async () => {
          await target.reconcileControls(apply);
          await target.permissions.reconcile(apply);
        });
    }
  };
  async function execute(activeRuntime: Runtime, saved: Action, e: Execution): Promise<ToolReceipt> {
    return span<ToolReceipt>(
      "gateway",
      "action.execute",
      {
        runId: e.run.id,
        epoch: e.run.epoch,
        actionId: saved.id,
        sessionId: e.session.id,
        toolCallId: toolReference(saved.toolCallId),
      },
      async () => {
        const receipt = async (outcome = saved.outcome) => {
          const result = await activeRuntime.permissions.receipt(saved.id);
          emit("gateway", "action.receipt", result.isError && result.state !== "waiting" ? "error" : "info", {
            attributes: {
              outcome: outcome ?? result.state,
              action: saved.request.type,
              isError: result.isError,
            },
          });
          return result;
        };
        if (["settled", "cancelled"].includes(saved.phase)) return receipt();
        const workspace = pages.pages.get(e.session.id);
        if (!workspace) throw new RuntimeError("session_lost");
        workspace.formPlan = await activeRuntime.formPlan(e.run.id);
        workspace.task = e.run.task;
        if (saved.request.type === "fill_section") {
          try {
            const sectionResult = await fillSection(activeRuntime, workspace, e, saved, (childAction, exec) =>
              execute(activeRuntime, childAction, exec),
            );
            emit(
              "gateway",
              "action.receipt",
              sectionResult.isError && sectionResult.state !== "waiting" ? "error" : "info",
              {
                attributes: {
                  outcome: sectionResult.state === "waiting" ? "waiting" : "succeeded",
                  action: saved.request.type,
                  isError: sectionResult.isError,
                },
              },
            );
            return sectionResult;
          } catch (error) {
            if (!(error instanceof RuntimeError)) throw error;
            const current = await activeRuntime.getExecution(e.run.id);
            if (current.run.status !== "running" || current.run.epoch !== e.run.epoch)
              return { ...(await receipt()), state: "waiting" };
            // The parent is orchestration only. Child ledger records retain all effects.
            await activeRuntime.settle(saved.id, "failed_with_effect", error.message);
            return receipt();
          }
        }
        if (saved.request.type === "verify_form")
          await workspace.observe(e, () => activeRuntime.assertCurrent(e.run.id, e.run.epoch));
        const workspaceFiles =
          saved.request.type === "upload_file" && registry
            ? await registry.files(activeRuntime.workspaceId).catch(() => undefined)
            : undefined;
        let freshlyInspected = false;
        if (saved.phase === "prepared") {
          try {
            if (saved.request.type === "upload_file") {
              const fileId = saved.request.fileId;
              if ((await workspace.attachmentState()).find((f) => f.id === fileId)?.accepted)
                throw new RuntimeError(
                  "attachment_existing_unverified: do not overwrite or duplicate an existing attachment",
                );
              await loadUpload(workspace, e, saved, workspaceFiles);
            }
            if (saved.request.type === "submit_application") {
              await activeRuntime.forms.submissionGuard(e.run.id);
              if (await workspace.receipt()) throw new RuntimeError("application_receipt_already_present");
              const state = await refreshForm(activeRuntime, workspace, e, false);
              if (state?.stage !== "ready_to_submit") throw new RuntimeError("application_not_ready");
              // Do not capture another observation: the submit target belongs to the caller's current snapshot.
            }
            const { binding, facts } = await span("gateway", "action.inspect", {}, () =>
              workspace.inspect(saved.request, e.session.profileId),
            );
            const bindingOrigin = originOf(binding.url);
            saved = await span("gateway", "policy.admit", {}, () =>
              activeRuntime.permissions.admit(
                saved.id,
                binding,
                workbenchPermission(
                  facts,
                  bindingOrigin !== null && pages.ordinaryOrigins.includes(bindingOrigin),
                ),
                apply,
                facts.search,
                facts.submit || /提交简历|提交申请|submit application|apply now/i.test(binding.label),
              ),
            );
            emit("gateway", "policy.decision", "info", {
              attributes: {
                decision: saved.permission?.decision ?? "",
                level: saved.permission?.level ?? "",
                outcome: saved.phase,
              },
            });
            freshlyInspected = saved.phase === "ready";
          } catch (error) {
            emit("gateway", "action.inspect", "error", errorFields(error));
            if (!(error instanceof RuntimeError)) throw error;
            await activeRuntime.settle(saved.id, "failed_no_effect", error.message);
            return receipt("failed_no_effect");
          }
        }
        if (saved.phase !== "ready") return { ...(await receipt()), state: "waiting" as const };
        if (
          (["chat_send", "submit_application"].includes(saved.request.type) ||
            (saved.request.type === "click" && saved.permission?.level !== "L0")) &&
          !(await pages.visible(e))
        ) {
          await activeRuntime.permissions.defer(saved.id, apply);
          return { ...(await receipt()), state: "waiting" as const };
        }
        let dispatched = false;
        let dispatchRequested = false;
        let result: string;
        try {
          if (saved.request.type === "upload_file" && !workspace.upload)
            await loadUpload(workspace, e, saved, workspaceFiles);
          if (!freshlyInspected) {
            const { binding } = await span("gateway", "action.reinspect", {}, () =>
              workspace.inspect(saved.request, e.session.profileId),
            );
            if (!(await activeRuntime.permissions.validate(saved.id, binding))) return receipt();
          }
          if (saved.request.type === "submit_application") {
            await activeRuntime.forms.submissionGuard(e.run.id);
            const proof = JSON.parse(await workspace.verify()) as { complete?: boolean };
            if (!proof.complete || (await workspace.attachmentState()).some((f) => !f.accepted))
              throw new RuntimeError("application_not_ready");
          }
          const request = saved.request;
          if (request.type === "open_tab" || request.type === "switch_tab" || request.type === "close_tab") {
            const fresh = await span("gateway", "action.revalidate", {}, () =>
              workspace.inspect(saved.request, e.session.profileId),
            );
            if (!(await activeRuntime.permissions.validate(saved.id, fresh.binding)))
              throw new RuntimeError("authorization_invalidated");
            dispatchRequested = true;
            await span("gateway", "action.dispatch", {}, () => activeRuntime.dispatch(saved.id));
            dispatched = true;
            if (request.type === "open_tab") {
              const opened = await span("gateway", "browser.open_tab", { sessionId: e.session.id }, () =>
                pages.openTab(e, request.url),
              );
              await activeRuntime.recovery.activateTab(
                e.session.id,
                e.lease.epoch,
                opened.instanceId,
                opened.url,
                opened.title,
              );
              result = JSON.stringify({
                kind: "tab_state",
                action: "open_tab",
                reused: opened.reused,
                activeTabId: opened.instanceId,
                url: opened.url,
                title: opened.title,
                tabs: opened.tabs,
              });
            } else if (request.type === "switch_tab") {
              const switched = await span("gateway", "browser.switch_tab", { sessionId: e.session.id }, () =>
                pages.switchTab(e, request.tabId),
              );
              await activeRuntime.recovery.activateTab(
                e.session.id,
                e.lease.epoch,
                switched.instanceId,
                switched.url,
                switched.title,
              );
              result = JSON.stringify({
                kind: "tab_state",
                action: "switch_tab",
                activeTabId: switched.instanceId,
                url: switched.url,
                title: switched.title,
                tabs: switched.tabs,
              });
            } else {
              const closed = await span("gateway", "browser.close_tab", { sessionId: e.session.id }, () =>
                pages.closeTab(e, request.tabId),
              );
              await activeRuntime.recovery.activateTab(
                e.session.id,
                e.lease.epoch,
                closed.activeInstanceId,
                closed.url,
                closed.title,
              );
              result = JSON.stringify({
                kind: "tab_state",
                action: "close_tab",
                closedTabId: closed.closedTabId,
                activeTabId: closed.activeInstanceId,
                url: closed.url,
                title: closed.title,
                tabs: closed.tabs,
              });
            }
          } else {
            let performRequest = request;
            if (performRequest.type === "read_page" && performRequest.offset > 0 && !performRequest.hash) {
              const offset = performRequest.offset;
              const url = new URL(workspace.page.url());
              url.hash = "";
              const document = (await activeRuntime.reading(e.run.id)).findLast(
                (d) => d.url === url.href && d.covered === offset,
              );
              if (!document) throw new RuntimeError("article_cursor_missing_restart_at_zero");
              performRequest = { ...performRequest, hash: document.hash };
            }
            result = await span("gateway", "browser.perform", {}, () =>
              workspace.perform(
                performRequest,
                async () => {
                  const fresh = await span("gateway", "action.revalidate", {}, () =>
                    workspace.inspect(saved.request, e.session.profileId),
                  );
                  if (!(await activeRuntime.permissions.validate(saved.id, fresh.binding)))
                    throw new RuntimeError("authorization_invalidated");
                  const chatSnapshot =
                    saved.request.type === "chat_send" ? await workspace.chat.snapshot() : undefined;
                  dispatchRequested = true;
                  await span("gateway", "action.dispatch", {}, () =>
                    activeRuntime.dispatch(saved.id, chatSnapshot),
                  );
                  dispatched = true;
                },
                () => activeRuntime.assertCurrent(e.run.id, e.run.epoch),
              ),
            );
          }
        } catch (error) {
          emit("gateway", "action.perform", "error", errorFields(error));
          if (error instanceof SearchVerificationError)
            emit("gateway", "search.verification", "error", {
              errorCode: error.code,
              attributes: error.diagnostic,
            });
          // An uncertain database commit is not proof of no browser effect. Leave
          // the durable phase for recovery instead of manufacturing a failure receipt.
          if (dispatchRequested && !dispatched && !(error instanceof RuntimeError)) throw error;
          if (
            saved.request.type === "open_tab" ||
            saved.request.type === "switch_tab" ||
            saved.request.type === "close_tab"
          ) {
            const reason = error instanceof RuntimeError ? error.message : "tab_operation_failed";
            await activeRuntime.settle(
              saved.id,
              dispatched ? "failed_with_effect" : "failed_no_effect",
              JSON.stringify({
                kind: "tab_error",
                recoverable: true,
                action: saved.request.type,
                reason,
                next:
                  reason === "tab_limit_reached"
                    ? "This conversation already has the maximum of 5 tabs. Inspect page.tabs and use switch_tab or close_tab first, or use navigate on the current tab."
                    : reason === "cannot_close_last_tab"
                      ? "Cannot close the only remaining tab in this conversation. Use navigate instead."
                      : "Inspect page.tabs for valid tab IDs or continue on the current tab with navigate.",
              }),
            );
            return receipt(dispatched ? "failed_with_effect" : "failed_no_effect");
          }
          if (readOnlyAction(saved.request)) {
            await activeRuntime.settle(
              saved.id,
              dispatched ? "failed_with_effect" : "failed_no_effect",
              JSON.stringify({
                kind: "read_unavailable",
                recoverable: true,
                reason: error instanceof RuntimeError ? error.message : "navigation_or_read_failed",
                next: "Read failed. Retry once with a new action, or choose another observed source/query. This is not article evidence. Do not request human takeover for an empty page.",
              }),
            );
            return receipt(dispatched ? "failed_with_effect" : "failed_no_effect");
          }
          if (dispatched && saved.request.type === "upload_file") {
            const fileId = saved.request.fileId;
            const accepted = await workspace.attachmentState().catch(() => []);
            if (accepted.find((f) => f.id === fileId)?.accepted) {
              await activeRuntime.forms.reconcileAttachment(saved.id);
              return receipt("succeeded");
            }
          }
          if (dispatched && saved.request.type === "submit_application") {
            const proof = await workspace.receipt().catch(() => null);
            if (proof && (await activeRuntime.forms.reconcileSubmission(saved.id, proof)))
              return receipt("succeeded");
          }
          workspace.upload = undefined;
          const errorMessage = error instanceof RuntimeError ? error.message : "browser_operation_failed";
          if (dispatched && !requiresQuarantine(saved)) {
            await activeRuntime.settle(
              saved.id,
              "failed_with_effect",
              JSON.stringify({
                kind: "action_failed",
                recoverable: true,
                action: saved.request.type,
                reason: errorMessage,
                next: "The ordinary UI interaction failed or timed out without quarantining the run. Observe the current page before retrying with a fresh target, clicking the visible label/card, or calling capture_screenshot.",
              }),
            );
            return receipt("failed_with_effect");
          }
          await activeRuntime.settle(saved.id, dispatched ? "unknown" : "failed_no_effect", errorMessage);
          if (dispatched) await activeRuntime.permissions.unknown(saved.id, apply);
          return receipt(dispatched ? "unknown" : "failed_no_effect");
        }
        // A lost commit acknowledgement must be resolved from the ledger on retry.
        await boundary("after_effect", saved);
        await span("gateway", "action.settle", {}, () => activeRuntime.settle(saved.id, "succeeded", result));
        await boundary("after_settlement", saved);
        workspace.upload = undefined;
        await pages.persist();
        return receipt("succeeded");
      },
    ).finally(() => {
      const workspace = pages.pages.get(e.session.id);
      if (workspace && saved.request.type === "upload_file") workspace.upload = undefined;
    });
  }
  // Independent of Temporal/model liveness. Revocation already blocks admission
  // in PostgreSQL; this loop drains inputs and acknowledges native control.
  const scheduleReconciliation = () => {
    if (reconciling) return;
    reconciling = true;
    void serialFor("__reconcile__", reconcile)
      .catch((error: unknown) => {
        emit("gateway", "control.reconcile", "error", errorFields(error), newContext());
        server.log.warn("Control acknowledgement unavailable; lease remains revoked");
      })
      .finally(() => {
        reconciling = false;
      });
  };
  const timer = setInterval(scheduleReconciliation, 50);
  server.addHook("onClose", async () => {
    clearInterval(timer);
    await Promise.allSettled([...lanes.values()]);
  });
  server.addHook("onReady", async () => {
    // Restoring old tabs may exceed Fastify's readiness deadline. Queue it in
    // the input lane so actions still wait for restoration, but health can respond.
    scheduleReconciliation();
  });
  server.addHook("onRequest", async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${token}`)
      return reply.code(401).send({ error: "unauthorized" });
  });
  server.setErrorHandler((error, _request, reply) => {
    reply
      .code(error instanceof RuntimeError ? error.statusCode : 500)
      .send({ error: error instanceof RuntimeError ? error.message : "browser_operation_failed" });
  });
  server.get("/healthz", async () => ({ ok: true, architecture: "workbench" }));
  server.post("/recover", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    const lane = await sessionLane(activeRuntime, runId);
    return serialFor(lane, async () => {
      const initial = await activeRuntime.getExecution(runId);
      await reconnectFor(activeRuntime).sync(initial.session.id);
      const e = await activeRuntime.getExecution(runId);
      const workspace = pages.pages.get(e.session.id);
      if (workspace && e.run.status === "running" && e.run.epoch === Number(input.epoch)) {
        workspace.task = e.run.task;
        const state = await refreshForm(activeRuntime, workspace, e);
        for (const a of await activeRuntime.forms.actions(e.run.id)) {
          if (a.phase !== "dispatching" && a.outcome !== "unknown") continue;
          if (a.parentId && state?.fields.find((f) => f.field === a.fieldKey)?.status === "verified")
            await activeRuntime.forms.reconcileField(a.id, "field_verified_after_interruption");
          if (a.request.type === "upload_file") {
            const fileId = a.request.fileId;
            if ((await workspace.attachmentState()).find((f) => f.id === fileId)?.accepted)
              await activeRuntime.forms.reconcileAttachment(a.id);
          }
          if (a.request.type === "submit_application") {
            const proof = await workspace.receipt();
            if (proof) await activeRuntime.forms.reconcileSubmission(a.id, proof);
          }
        }
      }
      return activeRuntime.recovery.retry(
        e.run.id,
        Number(input.epoch),
        Boolean(workspace && !workspace.page.isClosed()) || e.session.url === "about:blank",
        apply,
      );
    });
  });
  server.post("/request-input", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    await activeRuntime.requestInput(
      runId,
      Number(input.epoch),
      text(input.prompt, 2000),
      parseInputOptions(input),
    );
    return { ok: true };
  });
  server.post("/handoff", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    await activeRuntime.requestHandoff(runId, Number(input.epoch), text(input.prompt, 2000));
    return { ok: true };
  });
  server.post("/observe", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    const lane = await sessionLane(activeRuntime, runId);
    return serialFor(lane, async () => {
      const e = await activeRuntime.assertCurrent(runId, Number(input.epoch));
      const workspace = pages.pages.get(e.session.id) ?? (await pages.acquire(e));
      const page = await span("gateway", "browser.observe", { sessionId: e.session.id }, () =>
        workspace.observe(e, () => activeRuntime.assertCurrent(e.run.id, e.run.epoch)),
      ).catch(async (cause: unknown) => {
        if (
          cause instanceof RuntimeError &&
          ["page_observation_unstable", "page_load_failed"].includes(cause.message)
        ) {
          await activeRuntime.assertCurrent(e.run.id, e.run.epoch);
          return {
            id: randomUUID(),
            url: workspace.page.url(),
            title: "Page unavailable",
            text: "",
            elements: [],
            truncated: false,
            chat: null,
          };
        }
        throw cause;
      });
      const scope = context();
      if (scope) {
        scope.observationId = page.id;
        scope.sessionId = e.session.id;
      }
      emit("gateway", "observation.summary", "info", {
        attributes: {
          elements: page.elements.length,
          characters: page.text.length,
          truncated: page.truncated === true,
          busy: page.chat?.busy === true,
        },
      });
      await activeRuntime.savePage(e.run.id, e.run.epoch, page.url, page.title);
      const progress = await span("gateway", "progress.verify", {}, () =>
        activeRuntime.progress.observe(e.run.id, e.run.epoch, page),
      );
      emit("gateway", "progress.evidence", "info", {
        attributes: {
          count: progress.turns.length,
          verified: progress.turns.filter((turn) => turn.status === "verified").length,
          unchanged: progress.unchanged,
          passive: progress.passive,
          warning: progress.warning !== null,
        },
      });
      if (progress.warning) {
        if (["login_required", "challenge"].includes(page.chat?.status ?? ""))
          await activeRuntime.requestHandoff(e.run.id, e.run.epoch, progress.warning);
        else await activeRuntime.pauseExecution(e.run.id, e.run.epoch, progress.warning, "no_progress");
      }
      let formState = e.run.formState;
      if (await activeRuntime.formPlan(e.run.id))
        formState = await refreshForm(activeRuntime, workspace, e, false);
      const tabs = await pages.listTabs(e.session.id);
      return {
        ...(workspace.currentPage ?? page),
        tabs,
        progress,
        task: e.run.task,
        formState,
        formPlan: await activeRuntime.formPlan(e.run.id),
      };
    });
  });
  server.post("/screenshot", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    const lane = await sessionLane(activeRuntime, runId);
    return serialFor(lane, async () => {
      const e = await activeRuntime.assertCurrent(runId, Number(input.epoch));
      const workspace = pages.pages.get(e.session.id) ?? (await pages.acquire(e));
      const url = workspace.page.url();
      if (url !== "about:blank") {
        const verdict = await pages.diagnoseOrigin(url);
        if (!verdict.ok) {
          emit("gateway", "action.origin_blocked", "error", {
            errorCode: "origin_not_authorized",
            attributes: { action: "capture_screenshot", reason: verdict.reason },
          });
          throw new RuntimeError("origin_not_authorized", 403);
        }
      }
      const annotate = input.annotate === true;
      return span("gateway", "browser.screenshot", { sessionId: e.session.id }, () =>
        workspace.captureScreenshot({ annotate }).catch((cause: unknown) => {
          if (cause instanceof RuntimeError) throw cause;
          throw new RuntimeError("screenshot_unavailable", 409);
        }),
      );
    });
  });
  server.post("/handoff-status", async (request) => {
    const input = record(request.body);
    const sessionId = uuid(input.sessionId);
    return serialFor(sessionId, async () => {
      const withImage = input.withImage !== false;
      const workspace = pages.pages.get(sessionId);
      if (!workspace || workspace.page.isClosed()) throw new RuntimeError("session_lost", 409);
      return span<HandoffPageStatus>("gateway", "browser.handoff_status", { sessionId }, () =>
        workspace.inspectHandoffState(withImage),
      );
    });
  });
  server.post("/chat-plan", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    const lane = await sessionLane(activeRuntime, runId);
    return serialFor(lane, async () => {
      const e = await activeRuntime.assertCurrent(runId, Number(input.epoch));
      const workspace = pages.pages.get(e.session.id);
      if (!workspace) throw new RuntimeError("session_lost");
      return activeRuntime.progress.plan(
        e.run.id,
        e.run.epoch,
        parseQuestions(input.questions),
        await workspace.readyChat(() => activeRuntime.assertCurrent(e.run.id, e.run.epoch)),
      );
    });
  });
  server.post("/acquire", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const epoch = Number(input.epoch);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    const lane = await sessionLane(activeRuntime, runId);
    return serialFor(lane, async () => {
      const initial = await activeRuntime.assertCurrent(runId, epoch);
      const alreadyHealthy =
        initial.session.state === "open" &&
        initial.session.instanceId !== null &&
        initial.session.instanceId === pages.instances.get(initial.session.id) &&
        (await pages.healthy(initial.session.id).catch(() => false));
      if (!alreadyHealthy) {
        await reconnectFor(activeRuntime).sync(initial.session.id);
      }
      const e = alreadyHealthy ? initial : await activeRuntime.assertCurrent(runId, epoch);
      await pages.acquire(e);
      return { ok: true };
    });
  });
  server.post("/action", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    const lane = await sessionLane(activeRuntime, runId);
    return serialFor(lane, async () => {
      const e = await activeRuntime.assertCurrent(runId, Number(input.epoch));
      const action = parseAction(input.action);
      if (
        (action.type === "navigate" || action.type === "open_tab" || action.type === "read_page") &&
        action.url
      ) {
        const verdict = await pages.diagnoseOrigin(action.url);
        if (!verdict.ok) {
          emit("gateway", "action.origin_blocked", "error", {
            errorCode: "origin_not_authorized",
            attributes: { action: action.type, reason: verdict.reason },
          });
          throw new RuntimeError("origin_not_authorized", 403);
        }
      }
      const workspace = pages.pages.get(e.session.id);
      if (!workspace) throw new RuntimeError("session_lost");
      if (
        action.type !== "navigate" &&
        action.type !== "open_tab" &&
        action.type !== "switch_tab" &&
        action.type !== "close_tab" &&
        action.type !== "wait" &&
        !(action.type === "read_page" && action.url)
      ) {
        const verdict = await pages.diagnoseOrigin(workspace.page.url());
        if (!verdict.ok) {
          emit("gateway", "action.origin_blocked", "error", {
            errorCode: "origin_not_authorized",
            attributes: { action: action.type, reason: verdict.reason },
          });
          throw new RuntimeError("origin_not_authorized", 403);
        }
      }
      const saved = await activeRuntime.prepareAction(
        e.run.id,
        e.run.epoch,
        text(input.toolCallId, 200),
        action,
      );
      return execute(activeRuntime, saved, e);
    });
  });
  server.post("/resume-action", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    const lane = await sessionLane(activeRuntime, runId);
    return serialFor(lane, async () => {
      const e = await activeRuntime.assertCurrent(runId, Number(input.epoch));
      const saved = await activeRuntime.permissions.resume(uuid(input.actionId), e.run.id, e.run.epoch);
      return execute(activeRuntime, saved, e);
    });
  });
  server.post("/complete", async (request) => {
    const input = record(request.body);
    const runId = uuid(input.runId);
    const activeRuntime = await resolveRuntime(runId, workspaceHint(request.headers));
    const lane = await sessionLane(activeRuntime, runId);
    return serialFor(lane, async () => {
      if (input.status !== "completed" && input.status !== "failed")
        throw new RuntimeError("invalid_status", 400);
      let formWarning: string | null = null;
      const execution = await activeRuntime.getExecution(runId);
      const plan = await activeRuntime.formPlan(execution.run.id);
      if (
        input.status === "completed" &&
        execution.run.task?.kind === "apply_job" &&
        execution.run.task.application
      ) {
        const workspace = pages.pages.get(execution.session.id);
        if (!workspace) formWarning = "application_receipt_session_missing";
        else {
          workspace.task = execution.run.task;
          const receipt = await workspace.receipt();
          const submitted = (await activeRuntime.forms.actions(execution.run.id)).findLast(
            (a) => a.request.type === "submit_application" && a.outcome === "succeeded",
          );
          const saved = JSON.parse(submitted?.result ?? "null") as { reference?: string } | null;
          if (!receipt || saved?.reference !== receipt.reference) formWarning = "application_receipt_missing";
        }
      }
      if (
        input.status === "completed" &&
        execution.run.task?.kind !== "apply_job" &&
        plan &&
        execution.run.status === "running" &&
        execution.run.epoch === Number(input.epoch)
      ) {
        const workspace = pages.pages.get(execution.session.id);
        if (!workspace) formWarning = "form_verification_session_missing";
        else {
          workspace.formPlan = plan;
          await workspace.observe(execution, () =>
            activeRuntime.assertCurrent(execution.run.id, execution.run.epoch),
          );
          const result = JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})) as {
            complete?: boolean;
          };
          if (!result.complete)
            formWarning = "form_changed_before_completion: verify every requested field again";
        }
      }
      await activeRuntime.finish(
        runId,
        Number(input.epoch),
        input.status,
        text(input.summary),
        input.error === null ? null : text(input.error),
        (e, mode) => pages.control(e, mode),
        formWarning,
      );
      await reconcile();
      return { ok: true };
    });
  });
  return server;
}
