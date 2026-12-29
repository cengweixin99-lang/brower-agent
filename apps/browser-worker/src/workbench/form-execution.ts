import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { WorkspacePage } from "@pba/browser/workbench";
import {
  type Action,
  type AuthorizedAttachment,
  type BrowserAction,
  type Execution,
  type FormExecution,
  orderedFields,
  RuntimeError,
  type ToolReceipt,
} from "@pba/contracts/workbench";
import type { Runtime, WorkspaceFiles } from "@pba/runtime";

export async function refreshForm(
  runtime: Runtime,
  workspace: WorkspacePage,
  e: Execution,
  capture = true,
): Promise<FormExecution | undefined> {
  workspace.formPlan = await runtime.formPlan(e.run.id);
  workspace.task = e.run.task;
  if (!workspace.formPlan) return undefined;
  const page = capture
    ? await workspace.observe(e, () => runtime.assertCurrent(e.run.id, e.run.epoch))
    : workspace.currentPage;
  if (!page || page.url !== workspace.page.url()) throw new RuntimeError("form_observation_required");
  const result = JSON.parse(await workspace.verify()) as {
    fields?: { field: string; verified: boolean; reason: string | null; validationError?: string }[];
  };
  const fields: FormExecution["fields"] = workspace.formPlan.fields.map((expected) => {
    const proof = result.fields?.find((f) => f.field === expected.field);
    return {
      field: expected.field,
      status: proof?.verified
        ? "verified"
        : proof?.reason === "missing"
          ? "missing"
          : proof?.reason === "ambiguous"
            ? "ambiguous"
            : "invalid",
      reason: proof?.validationError ?? proof?.reason ?? "page_changed",
      observationId: page.id,
    };
  });
  const actions = await runtime.forms.actions(e.run.id);
  const attachments = (await workspace.attachmentState()).map((file) => ({
    ...file,
    accepted:
      file.accepted &&
      actions.some(
        (a) => a.request.type === "upload_file" && a.request.fileId === file.id && a.outcome === "succeeded",
      ),
  }));
  const submitted = actions.findLast(
    (a) => a.request.type === "submit_application" && a.outcome === "succeeded",
  );
  if (submitted && e.run.task?.kind === "apply_job") {
    const receipt = await workspace.receipt();
    const saved = JSON.parse(submitted.result ?? "null") as { reference?: string } | null;
    if (receipt && saved?.reference === receipt.reference) {
      const prior = (await runtime.getExecution(e.run.id)).run.formState;
      const state: FormExecution = {
        url: page.url,
        observationId: page.id,
        fields: prior?.fields.every((f) => f.status === "verified") ? prior.fields : fields,
        attachments: prior?.attachments.every((f) => f.accepted) ? prior.attachments : attachments,
        stage: "submitted",
        submission: { actionId: submitted.id, ...receipt },
      };
      await runtime.forms.save(e.run.id, e.run.epoch, state);
      return state;
    }
  }
  const filled =
    fields.every((f) => f.status === "verified") &&
    !e.run.task?.requiredFields.some(
      (f) => !workspace.formPlan?.fields.some((p) => p.field === f.field && p.value === f.value),
    );
  const state: FormExecution = {
    url: page.url,
    observationId: page.id,
    fields,
    attachments,
    stage: !filled
      ? "filling"
      : attachments.some((a) => !a.accepted)
        ? "attachments_pending"
        : e.run.task?.kind === "apply_job" && e.run.task.application
          ? "ready_to_submit"
          : "filled",
  };
  await runtime.forms.save(e.run.id, e.run.epoch, state);
  return state;
}

export async function fillSection(
  runtime: Runtime,
  workspace: WorkspacePage,
  e: Execution,
  parent: Action,
  execute: (a: Action, e: Execution) => Promise<ToolReceipt>,
): Promise<ToolReceipt> {
  if (parent.request.type !== "fill_section") throw new RuntimeError("invalid_section_action");
  const requested = parent.request.fields;
  const plan = await runtime.formPlan(e.run.id);
  if (!plan || plan.url !== workspace.page.url()) throw new RuntimeError("form_plan_missing_or_page_changed");
  const ordered = orderedFields(plan.fields);
  if (requested.some((key) => !plan.fields.some((f) => f.field === key)))
    throw new RuntimeError("section_field_not_planned");
  // Resume an approved child before replacing its observation. Its original
  // binding still goes through the normal permission and dispatch checks.
  const pending = (await runtime.forms.actions(e.run.id)).find(
    (a) => a.parentId === parent.id && ["ready", "awaiting_approval"].includes(a.phase),
  );
  if (pending) {
    const receipt = await execute(await runtime.permissions.resume(pending.id, e.run.id, e.run.epoch), e);
    if (receipt.state === "waiting")
      return { ...(await runtime.permissions.receipt(parent.id)), state: "waiting" };
  }
  const deadline = performance.now() + 90000;
  let state = await refreshForm(runtime, workspace, e);
  for (const expected of ordered.filter((f) => requested.includes(f.field))) {
    if (performance.now() >= deadline) break;
    // Dependencies outside this section must already be verified from live DOM.
    if (expected.dependsOn?.some((key) => state?.fields.find((f) => f.field === key)?.status !== "verified"))
      break;
    for (let attempt = 0; attempt < 2; attempt++) {
      await runtime.assertCurrent(e.run.id, e.run.epoch);
      const children = (await runtime.forms.actions(e.run.id)).filter(
        (a) => a.parentId === parent.id && a.fieldKey === expected.field,
      );
      const previous = children[attempt];
      if (previous?.phase === "dispatching")
        return { ...(await runtime.permissions.receipt(parent.id)), state: "waiting" };
      if (previous?.outcome === "unknown") {
        const resolved = await runtime.permissions.receipt(previous.id);
        if (resolved.state === "waiting")
          return { ...(await runtime.permissions.receipt(parent.id)), state: "waiting" };
        if (state?.fields.find((f) => f.field === expected.field)?.status === "verified") break;
        // Explicitly verified non-delivery may use the remaining bounded attempt.
        if (resolved.isError && attempt === 0) continue;
        break;
      }
      if (state?.fields.find((f) => f.field === expected.field)?.status === "verified") break;
      if (previous && ["settled", "cancelled"].includes(previous.phase)) {
        if (previous.result === "authorization_denied" || previous.result?.startsWith("manual_only")) break;
        if (
          attempt === 0 &&
          (previous.outcome === "failed_no_effect" ||
            previous.result?.includes("NOT dispatched") ||
            previous.result?.includes("selection was not clicked") ||
            previous.result?.startsWith("Search text entered:"))
        )
          continue;
        break;
      }
      const matches =
        workspace.currentPage?.elements.filter(
          (el) =>
            el.control &&
            (el.control.key === expected.field ||
              el.control.label === expected.field ||
              el.name.replace(/\*/g, "").trim() === expected.field),
        ) ?? [];
      const field = matches[0];
      if (matches.length !== 1 || !field?.control) break;
      let request: BrowserAction;
      if (typeof expected.value === "boolean" && field.control.actions.includes("set_checked"))
        request = { type: "set_checked", target: field.target, checked: expected.value };
      else if (
        attempt === 0 &&
        typeof expected.value === "string" &&
        field.control.kind === "combobox" &&
        field.control.actions.includes("fill") &&
        !field.control.options.includes(expected.value)
      )
        request = { type: "fill", target: field.target, text: expected.value };
      else if (typeof expected.value === "string" && field.control.actions.includes("select_option"))
        request = { type: "select_option", target: field.target, text: expected.value };
      else if (typeof expected.value === "string" && field.control.actions.includes("fill"))
        request = { type: "fill", target: field.target, text: expected.value };
      else break;
      const child = previous
        ? await runtime.permissions.resume(previous.id, e.run.id, e.run.epoch)
        : await runtime.forms.child(parent, expected.field, request, attempt);
      const receipt = await execute(child, e);
      const current = await runtime.getExecution(e.run.id);
      if (
        receipt.state === "waiting" ||
        current.run.status !== "running" ||
        current.run.epoch !== e.run.epoch
      )
        return { ...(await runtime.permissions.receipt(parent.id)), state: "waiting" };
      // Bounded, read-only settling. No repeated input while async validation is pending.
      for (let read = 0; read < 3; read++) {
        state = await refreshForm(runtime, workspace, e);
        if (state?.fields.find((f) => f.field === expected.field)?.status === "verified") break;
        if (read < 2) await delay(150);
      }
      if (state?.fields.find((f) => f.field === expected.field)?.status === "verified") break;
      if (
        !receipt.isError &&
        !receipt.result.includes("NOT dispatched") &&
        !receipt.result.includes("selection was not clicked") &&
        !receipt.result.startsWith("Search text entered:")
      )
        break;
    }
  }
  state = await refreshForm(runtime, workspace, e);
  await runtime.settle(
    parent.id,
    "succeeded",
    JSON.stringify({
      kind: "section_verification",
      complete: requested.every((key) => state?.fields.find((f) => f.field === key)?.status === "verified"),
      requested,
      state,
    }),
  );
  return runtime.permissions.receipt(parent.id);
}

export async function loadUpload(
  workspace: WorkspacePage,
  e: Execution,
  action: Action,
  workspaceFiles?: WorkspaceFiles,
) {
  if (action.request.type !== "upload_file") return;
  const fileId = action.request.fileId;
  let file: AuthorizedAttachment | undefined = e.run.task?.attachments?.find((f) => f.id === fileId);
  let fromConversationAttachment = false;
  if (file) {
    if (e.run.task?.kind !== "apply_job") throw new RuntimeError("attachment_not_authorized");
  } else if (workspaceFiles) {
    const resolved = await workspaceFiles.resolveAttachmentPath(e.run.conversationId, fileId);
    if (resolved) {
      fromConversationAttachment = true;
      file = {
        id: resolved.attachment.id,
        field: "",
        path: resolved.absolutePath,
        name: resolved.name,
        sha256: resolved.attachment.sha256,
        mimeType: resolved.mimeType,
        acceptedSelector: "",
      };
    }
  }
  if (!file) throw new RuntimeError("attachment_not_authorized");
  // Open the authorized immutable path once; never accept paths from model tools.
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw new RuntimeError("authorized_attachment_unavailable");
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 10 * 1024 * 1024)
      throw new RuntimeError("attachment_size_invalid");
    const bounded = Buffer.alloc(10 * 1024 * 1024 + 1);
    let length = 0;
    while (length < bounded.length) {
      const { bytesRead } = await handle.read(bounded, length, bounded.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const buffer = bounded.subarray(0, length);
    if (buffer.length > 10 * 1024 * 1024 || createHash("sha256").update(buffer).digest("hex") !== file.sha256)
      throw new RuntimeError("attachment_hash_changed");
    const valid =
      file.mimeType === "application/pdf"
        ? buffer.subarray(0, 5).toString() === "%PDF-"
        : file.mimeType.endsWith("wordprocessingml.document")
          ? buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4]))
          : file.mimeType === "application/msword"
            ? buffer.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
            : fromConversationAttachment && file.mimeType === "image/png"
              ? buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
              : fromConversationAttachment && file.mimeType === "image/jpeg"
                ? buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
                : fromConversationAttachment && file.mimeType === "image/webp"
                  ? buffer.length >= 12 &&
                    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
                    buffer.subarray(8, 12).toString("ascii") === "WEBP"
                  : !buffer.includes(0);
    if (!valid) throw new RuntimeError("attachment_type_mismatch");
    workspace.upload = { file, buffer };
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw new RuntimeError("authorized_attachment_unavailable");
  } finally {
    await handle.close();
  }
}
