import {
  type Action,
  type BrowserAction,
  type FormExecution,
  newApplicationReference,
  RuntimeError,
} from "@pba/contracts/workbench";
import { assertExecution } from "../domain/state.ts";
import { required } from "./records.ts";
import type { Runtime } from "./runtime.ts";

// Form progress is a projection of fresh browser evidence, never a model claim.
export class Forms {
  readonly runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }
  actions(runId: string) {
    return this.runtime.tx(async (tx) => (await tx.list("actions")).filter((a) => a.runId === runId));
  }
  save(runId: string, epoch: number, state: FormExecution) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      e.run.formState = state;
      await tx.put("runs", e.run);
    });
  }
  async child(parent: Action, field: string, request: BrowserAction, attempt: number) {
    return this.runtime.prepareAction(
      parent.runId,
      parent.epoch,
      `${parent.id}:${parent.request.type === "fill_section" ? parent.request.fields.indexOf(field) : -1}:${attempt}`,
      request,
      { parentId: parent.id, fieldKey: field },
    );
  }
  // Only the gateway may use this after draining its lane and reading the page.
  // A matching value proves the local field effect; it never proves a submission.
  reconcileField(actionId: string, result: string) {
    return this.runtime.tx(async (tx) => {
      const a = await required(tx, "actions", actionId);
      if (
        !a.parentId ||
        !["fill", "select_option", "set_checked"].includes(a.request.type) ||
        a.permission?.decision !== "allow" ||
        a.permission.level !== "L1" ||
        !(a.phase === "dispatching" || a.outcome === "unknown")
      )
        return;
      a.phase = "settled";
      a.outcome = "succeeded";
      a.result = result;
      a.replyPending = false;
      await tx.put("actions", a);
      await tx.put("reconciliations", {
        ...this.runtime.entity(),
        actionId,
        conclusion: "occurred",
        evidence: ["Fresh field read matches the planned value and passes validation."],
        actorId: null,
        source: "system",
      });
    });
  }
  reconcileAttachment(actionId: string) {
    return this.runtime.tx(async (tx) => {
      const a = await required(tx, "actions", actionId);
      if (a.request.type !== "upload_file" || !(a.phase === "dispatching" || a.outcome === "unknown")) return;
      a.phase = "settled";
      a.outcome = "succeeded";
      a.result = JSON.stringify({ kind: "attachment_verification", id: a.request.fileId, accepted: true });
      await tx.put("actions", a);
      await tx.put("reconciliations", {
        ...this.runtime.entity(),
        actionId,
        conclusion: "occurred",
        evidence: ["Site acknowledgement matches the authorized attachment after dispatch."],
        actorId: null,
        source: "system",
      });
    });
  }
  reconcileSubmission(actionId: string, proof: { jobId: string; reference: string; url: string }) {
    return this.runtime.tx(async (tx) => {
      const a = await required(tx, "actions", actionId);
      const e = await this.runtime.execution(tx, a.runId);
      if (
        a.request.type !== "submit_application" ||
        !(a.phase === "dispatching" || a.outcome === "unknown") ||
        e.run.task?.application?.jobId !== proof.jobId ||
        !newApplicationReference(a.binding, proof.reference) ||
        new URL(e.run.task.application.jobUrl).origin !== new URL(proof.url).origin
      )
        return false;
      a.phase = "settled";
      a.outcome = "succeeded";
      a.result = JSON.stringify({ kind: "application_verification", complete: true, ...proof });
      await tx.put("actions", a);
      await tx.put("reconciliations", {
        ...this.runtime.entity(),
        actionId,
        conclusion: "occurred",
        evidence: ["Fresh matching application receipt after interrupted dispatch."],
        actorId: null,
        source: "system",
      });
      return true;
    });
  }
  submissionGuard(runId: string) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      const target = e.run.task?.application;
      if (!target || e.run.task?.forbidSubmission) throw new RuntimeError("application_contract_required");
      const sessions = await tx.list("sessions"),
        runs = await tx.list("runs");
      const previous = (await tx.list("actions")).find((a) => {
        if (
          a.request.type !== "submit_application" ||
          (a.phase !== "dispatching" && !["succeeded", "unknown"].includes(a.outcome ?? ""))
        )
          return false;
        const run = runs.find((r) => r.id === a.runId);
        return (
          sessions.find((s) => s.id === a.sessionId)?.profileId === e.session.profileId &&
          run?.task?.application?.jobId === target.jobId &&
          new URL(run.task.application.jobUrl).origin === new URL(target.jobUrl).origin
        );
      });
      if (previous)
        throw new RuntimeError(
          "application_already_dispatched: read the receipt; never resubmit an uncertain application",
        );
    });
  }
}
