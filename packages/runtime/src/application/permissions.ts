import {
  type Action,
  type ActionBinding,
  type BrowserControl,
  type CommandMeta,
  type Execution,
  needsForm,
  type PermissionDecision,
  type Reconciliation,
  RuntimeError,
  savedFormPlan,
  type ToolReceipt,
} from "@pba/contracts/workbench";
import { actionReceipt, resolution, unresolved } from "../domain/actions.ts";
import { assertExecution, terminal, transition } from "../domain/state.ts";
import type { Transaction } from "../ports/store.ts";
import { required } from "./records.ts";
import type { Runtime } from "./runtime.ts";
import { restoreReceipts } from "./tool-receipts.ts";

type Apply = (e: Execution, mode: BrowserControl) => Promise<void>;
export class Permissions {
  readonly runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }
  async invalidate(tx: Transaction, runId: string) {
    for (const a of await tx.list("actions")) {
      if (a.runId !== runId || !["awaiting_approval", "ready"].includes(a.phase)) continue;
      a.phase = "cancelled";
      a.outcome = "failed_no_effect";
      a.result = "authorization_invalidated";
      await tx.put("actions", a);
      for (const p of await tx.list("approvals"))
        if (p.actionId === a.id && ["pending", "approved"].includes(p.status)) {
          p.status = "invalidated";
          await tx.put("approvals", p);
        }
    }
  }
  async park(
    tx: Transaction,
    a: Action,
    reason: "approval" | "handoff" | "uncertain_action" | "paused" | "no_progress",
    apply: Apply,
  ) {
    const e = await this.runtime.execution(tx, a.runId);
    // A concurrent stop/pause wins; the gateway's control reconciler will drain it.
    if (e.run.status !== "running") return;
    e.lease.epoch++;
    await apply(e, reason === "handoff" ? "human" : reason === "uncertain_action" ? "quarantined" : "paused");
    transition(e.run, "suspended");
    e.run.reason = reason;
    e.lease.state = reason === "handoff" ? "human" : reason === "uncertain_action" ? "quarantined" : "idle";
    e.lease.runId = e.lease.state === "idle" ? null : e.run.id;
    await tx.put("runs", e.run);
    await tx.put("leases", e.lease);
    await this.runtime.event(tx, await required(tx, "conversations", e.run.conversationId), reason);
  }
  defer(id: string, apply: Apply) {
    return this.runtime.tx(async (tx) => {
      const a = await required(tx, "actions", id);
      a.replyPending = true;
      await tx.put("actions", a);
      await this.park(tx, a, "paused", apply);
      const e = await this.runtime.execution(tx, a.runId);
      const c = await required(tx, "conversations", e.run.conversationId);
      await tx.put("messages", {
        ...this.runtime.entity(),
        conversationId: c.id,
        runId: a.runId,
        sequence: c.nextMessage++,
        role: "assistant",
        text: "点击尚未发送：请先选择此对话显示浏览器，再点击继续执行。将恢复已保存的原动作。",
      });
      await this.runtime.event(tx, c, "workspace_visibility_required");
    });
  }
  admit(
    id: string,
    binding: ActionBinding,
    permission: PermissionDecision,
    apply: Apply,
    trustedSearch = false,
    submission = false,
  ) {
    return this.runtime.tx(async (tx) => {
      const a = await required(tx, "actions", id);
      const e = await this.runtime.execution(tx, a.runId);
      assertExecution(e.run, e.lease, a.epoch);
      if (a.phase !== "prepared") return a;
      // Gate edits after the gateway inspects the actual target. Search fields
      // can precede a form; their purpose must not be supplied by the model.
      if (
        ["fill", "select_option", "set_checked"].includes(a.request.type) &&
        !(a.request.type === "fill" && trustedSearch && permission.decision === "allow") &&
        needsForm(e.run.goal, e.run.task) &&
        savedFormPlan((await tx.list("actions")).filter((action) => action.runId === a.runId))?.url !==
          binding.url
      )
        throw new RuntimeError("form_plan_required: declare all requested fields before editing");
      const readonlyEdit =
        e.run.task?.kind === "inspect_form" &&
        (([
          "fill",
          "select_option",
          "set_checked",
          "form_plan",
          "chat_send",
          "upload_file",
          "submit_application",
        ].includes(a.request.type) &&
          !trustedSearch) ||
          (a.request.type === "click" && permission.decision !== "allow"));
      if (
        e.run.task?.kind === "apply_job" &&
        e.run.task.application &&
        (submission || binding.label === e.run.task.application.submitLabel) &&
        a.request.type === "click"
      )
        throw new RuntimeError("use_submit_application: phase and duplicate checks are required");
      if (readonlyEdit || (e.run.task?.forbidSubmission && submission && !trustedSearch))
        throw new RuntimeError("task_action_forbidden: the saved task contract forbids this effect");
      a.binding = binding;
      a.permission = permission;
      const repeat = await this.runtime.progress.checkRepeat(tx, a, binding);
      if (repeat) {
        a.phase = "cancelled";
        a.outcome = "failed_no_effect";
        a.result = `repeated_action_blocked: ${repeat.message}`;
        if (repeat.pause) await this.park(tx, a, "no_progress", apply);
        await tx.put("actions", a);
        return a;
      }
      if (permission.decision === "allow") a.phase = "ready";
      else {
        a.replyPending = true;
        const denied = (await tx.list("actions")).some(
          (old) =>
            old.runId === a.runId &&
            old.id !== a.id &&
            old.binding?.fingerprint === binding.fingerprint &&
            old.instructionSequence === a.instructionSequence &&
            old.result === "authorization_denied",
        );
        if (permission.decision === "manual" || denied) {
          a.phase = "cancelled";
          a.outcome = "failed_no_effect";
          a.result = denied ? "authorization_denied" : `manual_only: ${permission.reason}`;
          await this.park(tx, a, "handoff", apply);
        } else {
          a.phase = "awaiting_approval";
          await tx.put("approvals", {
            ...this.runtime.entity(),
            actionId: a.id,
            digest: binding.fingerprint,
            status: "pending",
            expiresAt: new Date(Date.now() + 300000).toISOString(),
            actorId: null,
          });
          await this.park(tx, a, "approval", apply);
        }
      }
      await tx.put("actions", a);
      return a;
    });
  }
  decide(id: string, meta: CommandMeta, digest: string, decision: "approved" | "denied") {
    return this.runtime.tx((tx) =>
      this.runtime.command(tx, meta, JSON.stringify(["approval", id, digest, decision]), async () => {
        const p = await required(tx, "approvals", id);
        const a = await required(tx, "actions", p.actionId);
        const e = await this.runtime.execution(tx, a.runId);
        const c = await required(tx, "conversations", e.run.conversationId);
        if (c.version !== meta.expectedVersion) throw new RuntimeError("version_conflict");
        if (
          p.status !== "pending" ||
          a.phase !== "awaiting_approval" ||
          e.run.status !== "suspended" ||
          e.run.reason !== "approval"
        )
          throw new RuntimeError("approval_not_available");
        if (digest !== p.digest) throw new RuntimeError("approval_binding_mismatch");
        p.actorId = this.runtime.workspaceId;
        p.status = Date.parse(p.expiresAt) <= Date.now() ? "invalidated" : decision;
        if (p.status === "approved") a.phase = "ready";
        else {
          a.phase = "cancelled";
          a.outcome = "failed_no_effect";
          a.result = p.status === "denied" ? "authorization_denied" : "authorization_expired";
        }
        transition(e.run, "queued");
        e.run.reason = null;
        await tx.put("approvals", p);
        await tx.put("actions", a);
        await tx.put("runs", e.run);
        await this.runtime.event(tx, c, "approval_decided");
        return a.id;
      }),
    );
  }
  // Rebind only the execution epoch. The request, target and approval digest are immutable.
  resume(id: string, runId: string, epoch: number) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const a = await required(tx, "actions", id);
      if (a.runId !== runId || (!a.replyPending && !a.parentId))
        throw new RuntimeError("continuation_not_available");
      if (a.parentId) {
        const parent = await required(tx, "actions", a.parentId);
        if (parent.runId !== runId || parent.phase !== "prepared" || !parent.replyPending)
          throw new RuntimeError("section_continuation_not_available");
      }
      a.epoch = epoch;
      await tx.put("actions", a);
      return a;
    });
  }
  validate(id: string, binding: ActionBinding) {
    return this.runtime.tx(async (tx) => {
      const a = await required(tx, "actions", id);
      const e = await this.runtime.execution(tx, a.runId);
      assertExecution(e.run, e.lease, a.epoch);
      if (a.phase !== "ready") throw new RuntimeError("action_not_ready");
      const approval = (await tx.list("approvals")).find((p) => p.actionId === id);
      const c = await required(tx, "conversations", e.run.conversationId);
      const latest = (await tx.list("messages"))
        .filter((m) => m.runId === a.runId && m.role === "user")
        .at(-1)?.sequence;
      if (
        Object.entries(binding).some(([key, value]) => a.binding?.[key as keyof ActionBinding] !== value) ||
        latest !== a.instructionSequence ||
        (a.permission?.decision === "confirm" &&
          (approval?.status !== "approved" || Date.parse(approval.expiresAt) <= Date.now()))
      ) {
        a.phase = "cancelled";
        a.outcome = "failed_no_effect";
        a.result = "authorization_invalidated";
        if (approval) {
          approval.status = "invalidated";
          await tx.put("approvals", approval);
        }
        await tx.put("actions", a);
        await this.runtime.event(tx, c, "action_invalidated");
        return false;
      }
      return true;
    });
  }
  unknown(id: string, apply: Apply) {
    return this.runtime.tx(async (tx) => {
      const a = await required(tx, "actions", id);
      a.replyPending = true;
      await tx.put("actions", a);
      const firstNotice = !(await tx.list("reconciliations")).some((r) => r.actionId === id);
      if (firstNotice)
        await tx.put("reconciliations", {
          ...this.runtime.entity(),
          actionId: id,
          conclusion: "unknown",
          evidence: [a.result ?? "receipt_missing"],
          actorId: null,
          source: "system",
        });
      await this.park(tx, a, "uncertain_action", apply);
      const e = await this.runtime.execution(tx, a.runId);
      if (firstNotice && e.run.status === "suspended" && e.run.reason === "uncertain_action") {
        const c = await required(tx, "conversations", e.run.conversationId);
        await tx.put("messages", {
          ...this.runtime.entity(),
          conversationId: c.id,
          runId: a.runId,
          sequence: c.nextMessage++,
          role: "assistant",
          text: "浏览器动作已派发，但未取得足以确认结果的证据。本轮已暂停并隔离，不会自动重试，也不能认定动作没有生效或任务已完成。请检查当前网页，在动作结果核对中确认实际效果后再继续。",
        });
        await this.runtime.event(tx, c, "uncertain_action_notice");
      }
    });
  }
  resolve(id: string, meta: CommandMeta, conclusion: Reconciliation["conclusion"], evidence: string) {
    return this.runtime.tx((tx) =>
      this.runtime.command(tx, meta, JSON.stringify(["resolve", id, conclusion, evidence]), async () => {
        const a = await required(tx, "actions", id);
        const e = await this.runtime.execution(tx, a.runId);
        const c = await required(tx, "conversations", e.run.conversationId);
        if (c.version !== meta.expectedVersion) throw new RuntimeError("version_conflict");
        if (a.outcome !== "unknown" || !unresolved(a, await tx.list("reconciliations")))
          throw new RuntimeError("reconciliation_not_available");
        const records = await tx.list("reconciliations");
        const nextRecord = {
          ...this.runtime.entity(),
          actionId: id,
          conclusion,
          evidence: [evidence],
          actorId: this.runtime.workspaceId,
          source: "human" as const,
        };
        await tx.put("reconciliations", nextRecord);
        if (
          conclusion !== "unknown" &&
          e.lease.state === "quarantined" &&
          (e.lease.runId === null || terminal(e.run.status)) &&
          !(await tx.list("actions")).some(
            (item) => item.sessionId === e.session.id && unresolved(item, [...records, nextRecord]),
          )
        ) {
          e.lease.state = "idle";
          e.lease.runId = null;
          await tx.put("leases", e.lease);
        }
        await this.runtime.event(tx, c, "result_verified");
        return id;
      }),
    );
  }
  reconcile(apply: Apply) {
    return this.runtime.tx(async (tx) => {
      const records = await tx.list("reconciliations");
      const actions = await tx.list("actions");
      for (const lease of await tx.list("leases")) {
        if (!["quarantined", "human"].includes(lease.state)) continue;
        if (!lease.runId) {
          if (
            lease.state === "quarantined" &&
            !actions.some((a) => a.sessionId === lease.sessionId && unresolved(a, records))
          ) {
            lease.state = "idle";
            await tx.put("leases", lease);
          }
          continue;
        }
        const e = await this.runtime.execution(tx, lease.runId);
        if (
          e.run.reason !== "uncertain_action" ||
          actions.some((a) => a.sessionId === e.session.id && unresolved(a, records))
        )
          continue;
        if (lease.state === "human" && !terminal(e.run.status)) {
          e.run.reason = "handoff";
        } else {
          await apply(e, terminal(e.run.status) ? "idle" : "paused");
          e.lease.state = "idle";
          e.lease.runId = null;
          e.run.reason = terminal(e.run.status) ? null : "paused";
        }
        await tx.put("runs", e.run);
        await tx.put("leases", e.lease);
        await this.runtime.event(
          tx,
          await required(tx, "conversations", e.run.conversationId),
          "reconciliation_acknowledged",
        );
      }
    });
  }
  pending(runId: string) {
    return this.runtime.tx(async (tx) => {
      const action = (await tx.list("actions")).find(
        (a) => a.runId === runId && a.replyPending && !a.parentId,
      );
      if (action?.continuation) action.continuation = await restoreReceipts(tx, runId, action.continuation);
      return action ?? null;
    });
  }
  receipt(id: string): Promise<ToolReceipt> {
    return this.runtime.tx(async (tx) => {
      const a = await required(tx, "actions", id);
      return actionReceipt(a, resolution(a, await tx.list("reconciliations")));
    });
  }
}
