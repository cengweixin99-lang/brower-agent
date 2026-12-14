import {
  type ApplicationTarget,
  type AuthorizedAttachment,
  orderedFields,
  parseApplicationTarget,
  parseAttachment,
} from "./form-execution.ts";
import { type FormExpectation, formTask, parseFormFields } from "./forms.ts";
import { RuntimeError, record } from "./index.ts";

// Written by the user/API boundary, never by an agent tool. A model's form_plan
// is an execution plan and cannot replace or weaken this completion contract.
export interface TaskContract {
  version: 1;
  kind: "general" | "inspect_form" | "fill_form" | "apply_job";
  source: "explicit" | "legacy";
  requiredFields: FormExpectation[];
  forbidSubmission: boolean;
  application?: ApplicationTarget;
  attachments?: AuthorizedAttachment[];
}
export function parseTaskContract(value: unknown): TaskContract {
  const v = record(value);
  if (
    v.version !== 1 ||
    !["general", "inspect_form", "fill_form", "apply_job"].includes(String(v.kind)) ||
    !["explicit", "legacy"].includes(String(v.source)) ||
    typeof v.forbidSubmission !== "boolean" ||
    !Array.isArray(v.requiredFields)
  )
    throw new RuntimeError("invalid_task_contract", 400);
  const requiredFields = v.requiredFields.length ? parseFormFields(v.requiredFields) : [];
  if (!["fill_form", "apply_job"].includes(String(v.kind)) && requiredFields.length)
    throw new RuntimeError("invalid_task_fields", 400);
  orderedFields(requiredFields);
  const application = v.application === undefined ? undefined : parseApplicationTarget(v.application);
  if (
    v.kind === "apply_job" &&
    (v.forbidSubmission || (v.source === "explicit" && (!application || !requiredFields.length)))
  )
    throw new RuntimeError("application_contract_required");
  if (v.kind !== "apply_job" && application) throw new RuntimeError("invalid_application_scope");
  if (v.attachments !== undefined && (!Array.isArray(v.attachments) || v.attachments.length > 6))
    throw new RuntimeError("invalid_attachments");
  const attachments = (v.attachments as unknown[] | undefined)?.map(parseAttachment);
  if (attachments?.length && v.kind !== "apply_job") throw new RuntimeError("invalid_attachment_scope");
  if (attachments && new Set(attachments.map((a) => a.id)).size !== attachments.length)
    throw new RuntimeError("duplicate_attachment");
  return {
    ...(application ? { application } : {}),
    ...(attachments ? { attachments } : {}),
    version: 1,
    kind: v.kind as TaskContract["kind"],
    source: v.source as TaskContract["source"],
    requiredFields,
    forbidSubmission: v.forbidSubmission || v.kind === "inspect_form",
  };
}
// Compatibility for old clients only; resolve once, persist, and never infer a
// weaker contract from a clarification or a later sub-step instruction.
export function legacyTaskContract(goal: string): TaskContract {
  return {
    version: 1,
    kind: goal
      .split(/[。；;，,！!？?\n]/u)
      .some(
        (clause) =>
          /投(?:递)?(?:一份|这份|我的|一下)?简历|投递申请|提交简历|提交申请|申请(?:这个|该)?岗位|submit (?:the |an? )?application|apply for (?:the |an? )?(?:job|role)/iu.test(
            clause,
          ) &&
          !/只读|只看|只查看|不要|不必|不用|无需|禁止|不得|尚未|未曾|没有|不提交|不投递|do not|don't|without|not submitted/iu.test(
            clause,
          ),
      )
      ? "apply_job"
      : formTask(goal)
        ? "fill_form"
        : "general",
    source: "legacy",
    requiredFields: [],
    forbidSubmission: false,
  };
}
export function needsForm(goal: string, contract?: TaskContract): boolean {
  return contract ? ["fill_form", "apply_job"].includes(contract.kind) : formTask(goal);
}
