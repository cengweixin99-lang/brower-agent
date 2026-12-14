import { randomUUID } from "node:crypto";
import { type HandoffPageStatus, SearchVerificationError } from "@pba/browser/workbench";
import {
  type Action,
  type Execution,
  parseAction,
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
import type { Runtime } from "@pba/runtime";
import Fastify from "fastify";
import { fillSection, loadUpload, refreshForm } from "./form-execution.ts";
import type { WorkspacePages } from "./pages.ts";
import { Reconnect } from "./reconnect.ts";

export type GatewayBoundary = (stage: "after_effect" | "after_settlement", action: Action) => Promise<void>;

export function gatewayServer(
  runtime: Runtime,
  pages: WorkspacePages,
  token: string,
  boundary: GatewayBoundary = async () => {},
) {
  const server = Fastify({ logger: false });
  traceHttp(server, "gateway", true);
  // This serial lane includes release: it cannot acknowledge stopped while an input is in flight.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>) => {
    const scope = context();
    const queued = performance.now();
    const run = () => {
      if (scope)
        emit(
          "gateway",
          "queue.wait",
          "info",
          { attributes: { waitMs: Math.round(performance.now() - queued) } },
          scope,
        );
      return work();
    };
    const next = tail.then(run, run);
    tail = next.catch(() => {});
    return next;
  };
  let reconciling = false;
  const reconnect = new Reconnect(runtime, pages);
  let lastSync = 0;
  const apply = (e: Execution, mode: Parameters<WorkspacePages["control"]>[1]) => pages.control(e, mode);
  const reconcile = async () => {
    if (Date.now() - lastSync > 2000) {
      await reconnect.sync();
      lastSync = Date.now();
    }
    if (await runtime.reconciliationPending())
      await span("gateway", "control.reconcile", {}, async () => {
        await runtime.reconcileControls(apply);
        await runtime.permissions.reconcile(apply);
      });
  };
  async function execute(saved: Action, e: Execution): Promise<ToolReceipt> {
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
          const result = await runtime.permissions.receipt(saved.id);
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
        workspace.formPlan = await runtime.formPlan(e.run.id);
        workspace.task = e.run.task;
        if (saved.request.type === "fill_section") {
          try {
            return await fillSection(runtime, workspace, e, saved, execute);
          } catch (error) {
            if (!(error instanceof RuntimeError)) throw error;
            const current = await runtime.getExecution(e.run.id);
            if (current.run.status !== "running" || current.run.epoch !== e.run.epoch)
              return { ...(await receipt()), state: "waiting" };
            // The parent is orchestration only. Child ledger records retain all effects.
            await runtime.settle(saved.id, "failed_with_effect", error.message);
            return receipt();
          }
        }
        if (saved.request.type === "verify_form")
          await workspace.observe(e, () => runtime.assertCurrent(e.run.id, e.run.epoch));
        if (saved.phase === "prepared") {
          try {
            if (saved.request.type === "upload_file") {
              const fileId = saved.request.fileId;
              if ((await workspace.attachmentState()).find((f) => f.id === fileId)?.accepted)
                throw new RuntimeError(
                  "attachment_existing_unverified: do not overwrite or duplicate an existing attachment",
                );
              await loadUpload(workspace, e, saved);
            }
            if (saved.request.type === "submit_application") {
              await runtime.forms.submissionGuard(e.run.id);
              if (await workspace.receipt()) throw new RuntimeError("application_receipt_already_present");
              const state = await refreshForm(runtime, workspace, e, false);
              if (state?.stage !== "ready_to_submit") throw new RuntimeError("application_not_ready");
              // Do not capture another observation: the submit target belongs to the caller's current snapshot.
            }
            const { binding, facts } = await span("gateway", "action.inspect", {}, () =>
              workspace.inspect(saved.request, e.session.profileId),
            );
            saved = await span("gateway", "policy.admit", {}, () =>
              runtime.permissions.admit(
                saved.id,
                binding,
                workbenchPermission(facts, pages.ordinaryOrigins.includes(new URL(binding.url).origin)),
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
          } catch (error) {
            emit("gateway", "action.inspect", "error", errorFields(error));
            if (!(error instanceof RuntimeError)) throw error;
            await runtime.settle(saved.id, "failed_no_effect", error.message);
            return receipt("failed_no_effect");
          }
        }
        if (saved.phase !== "ready") return { ...(await receipt()), state: "waiting" as const };
        if (
          ["click", "chat_send", "submit_application"].includes(saved.request.type) &&
          !(await pages.visible(e))
        ) {
          await runtime.permissions.defer(saved.id, apply);
          return { ...(await receipt()), state: "waiting" as const };
        }
        let dispatched = false;
        let dispatchRequested = false;
        let result: string;
        try {
          const { binding } = await span("gateway", "action.reinspect", {}, () =>
            workspace.inspect(saved.request, e.session.profileId),
          );
          if (!(await runtime.permissions.validate(saved.id, binding))) return receipt();
          if (saved.request.type === "upload_file" && !workspace.upload)
            await loadUpload(workspace, e, saved);
          if (saved.request.type === "submit_application") {
            await runtime.forms.submissionGuard(e.run.id);
            const proof = JSON.parse(await workspace.verify()) as { complete?: boolean };
            if (!proof.complete || (await workspace.attachmentState()).some((f) => !f.accepted))
              throw new RuntimeError("application_not_ready");
          }
          let request = saved.request;
          if (request.type === "read_page" && request.offset > 0 && !request.hash) {
            const offset = request.offset;
            const url = new URL(workspace.page.url());
            url.hash = "";
            const document = (await runtime.reading(e.run.id)).findLast(
              (d) => d.url === url.href && d.covered === offset,
            );
            if (!document) throw new RuntimeError("article_cursor_missing_restart_at_zero");
            request = { ...request, hash: document.hash };
          }
          result = await span("gateway", "browser.perform", {}, () =>
            workspace.perform(
              request,
              async () => {
                const fresh = await span("gateway", "action.revalidate", {}, () =>
                  workspace.inspect(saved.request, e.session.profileId),
                );
                if (!(await runtime.permissions.validate(saved.id, fresh.binding)))
                  throw new RuntimeError("authorization_invalidated");
                const chatSnapshot =
                  saved.request.type === "chat_send" ? await workspace.chat.snapshot() : undefined;
                dispatchRequested = true;
                await span("gateway", "action.dispatch", {}, () => runtime.dispatch(saved.id, chatSnapshot));
                dispatched = true;
              },
              () => runtime.assertCurrent(e.run.id, e.run.epoch),
            ),
          );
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
          if (readOnlyAction(saved.request)) {
            await runtime.settle(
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
              await runtime.forms.reconcileAttachment(saved.id);
              return receipt("succeeded");
            }
          }
          if (dispatched && saved.request.type === "submit_application") {
            const proof = await workspace.receipt().catch(() => null);
            if (proof && (await runtime.forms.reconcileSubmission(saved.id, proof)))
              return receipt("succeeded");
          }
          workspace.upload = undefined;
          await runtime.settle(
            saved.id,
            dispatched ? "unknown" : "failed_no_effect",
            error instanceof RuntimeError ? error.message : "browser_operation_failed",
          );
          if (dispatched) await runtime.permissions.unknown(saved.id, apply);
          return receipt(dispatched ? "unknown" : "failed_no_effect");
        }
        // A lost commit acknowledgement must be resolved from the ledger on retry.
        await boundary("after_effect", saved);
        await span("gateway", "action.settle", {}, () => runtime.settle(saved.id, "succeeded", result));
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
    void serial(reconcile)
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
    await tail;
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
  server.post("/recover", async (request) =>
    serial(async () => {
      const input = record(request.body);
      const runId = uuid(input.runId);
      const initial = await runtime.getExecution(runId);
      await reconnect.sync(initial.session.id);
      const e = await runtime.getExecution(runId);
      const workspace = pages.pages.get(e.session.id);
      if (workspace && e.run.status === "running" && e.run.epoch === Number(input.epoch)) {
        workspace.task = e.run.task;
        const state = await refreshForm(runtime, workspace, e);
        for (const a of await runtime.forms.actions(e.run.id)) {
          if (a.phase !== "dispatching" && a.outcome !== "unknown") continue;
          if (a.parentId && state?.fields.find((f) => f.field === a.fieldKey)?.status === "verified")
            await runtime.forms.reconcileField(a.id, "field_verified_after_interruption");
          if (a.request.type === "upload_file") {
            const fileId = a.request.fileId;
            if ((await workspace.attachmentState()).find((f) => f.id === fileId)?.accepted)
              await runtime.forms.reconcileAttachment(a.id);
          }
          if (a.request.type === "submit_application") {
            const proof = await workspace.receipt();
            if (proof) await runtime.forms.reconcileSubmission(a.id, proof);
          }
        }
      }
      return runtime.recovery.retry(
        e.run.id,
        Number(input.epoch),
        Boolean(workspace && !workspace.page.isClosed()) || e.session.url === "about:blank",
        apply,
      );
    }),
  );
  server.post("/request-input", async (request) => {
    const input = record(request.body);
    await runtime.requestInput(uuid(input.runId), Number(input.epoch), text(input.prompt, 2000));
    return { ok: true };
  });
  server.post("/handoff", async (request) => {
    const input = record(request.body);
    await runtime.requestHandoff(uuid(input.runId), Number(input.epoch), text(input.prompt, 2000));
    return { ok: true };
  });
  server.post("/observe", async (request) =>
    serial(async () => {
      const input = record(request.body);
      const e = await runtime.assertCurrent(uuid(input.runId), Number(input.epoch));
      const workspace = pages.pages.get(e.session.id) ?? (await pages.acquire(e));
      const page = await span("gateway", "browser.observe", { sessionId: e.session.id }, () =>
        workspace.observe(e, () => runtime.assertCurrent(e.run.id, e.run.epoch)),
      ).catch(async (cause: unknown) => {
        if (
          cause instanceof RuntimeError &&
          ["page_observation_unstable", "page_load_failed"].includes(cause.message)
        ) {
          await runtime.assertCurrent(e.run.id, e.run.epoch);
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
      await runtime.savePage(e.run.id, e.run.epoch, page.url, page.title);
      const progress = await span("gateway", "progress.verify", {}, () =>
        runtime.progress.observe(e.run.id, e.run.epoch, page),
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
          await runtime.requestHandoff(e.run.id, e.run.epoch, progress.warning);
        else await runtime.pauseExecution(e.run.id, e.run.epoch, progress.warning, "no_progress");
      }
      let formState = e.run.formState;
      if (await runtime.formPlan(e.run.id)) formState = await refreshForm(runtime, workspace, e, false);
      return {
        ...(workspace.currentPage ?? page),
        progress,
        task: e.run.task,
        formState,
        formPlan: await runtime.formPlan(e.run.id),
      };
    }),
  );
  server.post("/screenshot", async (request) =>
    serial(async () => {
      const input = record(request.body);
      const e = await runtime.assertCurrent(uuid(input.runId), Number(input.epoch));
      const workspace = pages.pages.get(e.session.id) ?? (await pages.acquire(e));
      const url = workspace.page.url();
      if (url !== "about:blank" && !(await pages.allows(url)))
        throw new RuntimeError("origin_not_authorized", 403);
      const annotate = input.annotate === true;
      return span("gateway", "browser.screenshot", { sessionId: e.session.id }, () =>
        workspace.captureScreenshot({ annotate }).catch((cause: unknown) => {
          if (cause instanceof RuntimeError) throw cause;
          throw new RuntimeError("screenshot_unavailable", 409);
        }),
      );
    }),
  );
  server.post("/handoff-status", async (request) =>
    serial(async () => {
      const input = record(request.body);
      const sessionId = uuid(input.sessionId);
      const withImage = input.withImage !== false;
      const workspace = pages.pages.get(sessionId);
      if (!workspace || workspace.page.isClosed()) throw new RuntimeError("session_lost", 409);
      return span<HandoffPageStatus>("gateway", "browser.handoff_status", { sessionId }, () =>
        workspace.inspectHandoffState(withImage),
      );
    }),
  );
  server.post("/chat-plan", async (request) =>
    serial(async () => {
      const input = record(request.body);
      const e = await runtime.assertCurrent(uuid(input.runId), Number(input.epoch));
      const workspace = pages.pages.get(e.session.id);
      if (!workspace) throw new RuntimeError("session_lost");
      return runtime.progress.plan(
        e.run.id,
        e.run.epoch,
        parseQuestions(input.questions),
        await workspace.readyChat(() => runtime.assertCurrent(e.run.id, e.run.epoch)),
      );
    }),
  );
  server.post("/acquire", async (request) =>
    serial(async () => {
      const input = record(request.body);
      const runId = uuid(input.runId);
      const epoch = Number(input.epoch);
      const initial = await runtime.assertCurrent(runId, epoch);
      await reconnect.sync(initial.session.id);
      const e = await runtime.assertCurrent(runId, epoch);
      await pages.acquire(e);
      return { ok: true };
    }),
  );
  server.post("/action", async (request) =>
    serial(async () => {
      const input = record(request.body);
      const e = await runtime.assertCurrent(uuid(input.runId), Number(input.epoch));
      const action = parseAction(input.action);
      if (
        (action.type === "navigate" || action.type === "read_page") &&
        action.url &&
        !(await pages.allows(action.url))
      )
        throw new RuntimeError("origin_not_authorized", 403);
      const workspace = pages.pages.get(e.session.id);
      if (!workspace) throw new RuntimeError("session_lost");
      if (
        action.type !== "navigate" &&
        !(action.type === "read_page" && action.url) &&
        !(await pages.allows(workspace.page.url()))
      )
        throw new RuntimeError("origin_not_authorized", 403);
      const saved = await runtime.prepareAction(e.run.id, e.run.epoch, text(input.toolCallId, 200), action);
      return execute(saved, e);
    }),
  );
  server.post("/resume-action", async (request) =>
    serial(async () => {
      const input = record(request.body);
      const e = await runtime.assertCurrent(uuid(input.runId), Number(input.epoch));
      const saved = await runtime.permissions.resume(uuid(input.actionId), e.run.id, e.run.epoch);
      return execute(saved, e);
    }),
  );
  server.post("/complete", async (request) =>
    serial(async () => {
      const input = record(request.body);
      if (input.status !== "completed" && input.status !== "failed")
        throw new RuntimeError("invalid_status", 400);
      let formWarning: string | null = null;
      const execution = await runtime.getExecution(uuid(input.runId));
      const plan = await runtime.formPlan(execution.run.id);
      if (input.status === "completed" && execution.run.task?.kind === "apply_job") {
        const workspace = pages.pages.get(execution.session.id);
        if (!workspace) formWarning = "application_receipt_session_missing";
        else {
          workspace.task = execution.run.task;
          const receipt = await workspace.receipt();
          const submitted = (await runtime.forms.actions(execution.run.id)).findLast(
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
            runtime.assertCurrent(execution.run.id, execution.run.epoch),
          );
          const result = JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})) as {
            complete?: boolean;
          };
          if (!result.complete)
            formWarning = "form_changed_before_completion: verify every requested field again";
        }
      }
      await runtime.finish(
        uuid(input.runId),
        Number(input.epoch),
        input.status,
        text(input.summary),
        input.error === null ? null : text(input.error),
        (e, mode) => pages.control(e, mode),
        formWarning,
      );
      await reconcile();
      return { ok: true };
    }),
  );
  return server;
}
