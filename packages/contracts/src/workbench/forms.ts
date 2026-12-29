import { newApplicationReference } from "./form-execution.ts";
import type { Action } from "./index.ts";
import { RuntimeError, record, text } from "./index.ts";
import { needsForm, type TaskContract } from "./task.ts";

export interface FormExpectation {
  field: string;
  dependsOn?: string[];
  value: string | boolean;
}
export interface FormPlan {
  url: string;
  fields: FormExpectation[];
}
export interface FormControl {
  key: string;
  section?: string;
  readOnly?: boolean;
  valueState?: "unread" | "empty" | "present" | "redacted";
  validationError?: string | null;
  file?: { selectedCount: number; accept: string | null; multiple: boolean };
  label?: string;
  kind: string;
  required: boolean;
  options: string[];
  actions: string[];
}
export function parseFormFields(input: unknown): FormExpectation[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 64)
    throw new RuntimeError("invalid_form_plan");
  const fields = input.map((value) => {
    const row = record(value);
    if (typeof row.value !== "boolean" && (typeof row.value !== "string" || row.value.length > 8000))
      throw new RuntimeError("invalid_form_value");
    const dependsOn = row.dependsOn;
    if (
      dependsOn !== undefined &&
      (!Array.isArray(dependsOn) || dependsOn.length > 16 || dependsOn.some((v) => typeof v !== "string"))
    )
      throw new RuntimeError("invalid_form_dependencies");
    return {
      field: text(row.field, 300),
      value: row.value as string | boolean,
      ...(dependsOn === undefined ? {} : { dependsOn: (dependsOn as string[]).map((v) => text(v, 300)) }),
    };
  });
  if (new Set(fields.map((f) => f.field)).size !== fields.length)
    throw new RuntimeError("duplicate_form_field");
  return fields;
}
export function formTask(goal: string): boolean {
  return (
    /表单|申请表|简历|application form|recruitment form/i.test(goal) &&
    goal
      .split(/[。；;，,！!？?\n]/u)
      .map((clause) =>
        clause
          .replace(/(?:尚未|还未|未曾|没有)(?:填写|填入|录入)/gu, "")
          .replace(/(?:不得|不要|不能)(?:声称|宣称|报告)[^。；;，,！!？?\n]{0,40}?(?:填写|填入|录入)/gu, ""),
      )
      .some(
        (clause) =>
          /填写|填入|录入|\bfill\b/i.test(clause) &&
          !/(?:不要|不用|不必|无需|禁止|不得|切勿|严禁|别|不|do not|don't|never|without)\s*(?:(?:再|重新)|(?:[^\s。；;，,！!？?\n]{1,12}[、/或及和]\s*)+|(?:(?:log\s*in|sign\s*in|click|submit|send)\s+(?:or|and)\s+)+)?(?:填写|填入|录入|\bfill\b)/iu.test(
            clause,
          ),
      )
  );
}
export function savedFormPlan(actions: Action[]): FormPlan | undefined {
  let plan: FormPlan | undefined;
  for (const a of actions) {
    if (a.request.type !== "form_plan" || a.outcome !== "succeeded" || !a.binding) continue;
    if (!plan || plan.url !== a.binding.url) {
      plan = { url: a.binding.url, fields: [...a.request.fields] };
      continue;
    }
    for (const field of a.request.fields) {
      const index = plan.fields.findIndex((f) => f.field === field.field);
      if (index < 0) plan.fields.push(field);
      else plan.fields[index] = field;
    }
  }
  return plan;
}
function isLegacyApplicationSubmitAction(action: Action): boolean {
  if (action.outcome !== "succeeded") return false;
  if (action.request.type === "submit_application") return true;
  if (action.request.type !== "click") return false;
  const label = action.binding?.label ?? "";
  return (
    action.permission?.decision === "confirm" ||
    /提交|投递|确认申请|立即申请|发送申请|完成申请|submit|apply/i.test(label)
  );
}
export function formCompletion(actions: Action[], goal: string, task?: TaskContract): string | null {
  if (task?.kind === "apply_job") {
    if (!task.application) {
      return actions.some(isLegacyApplicationSubmitAction)
        ? null
        : "application_submission_unverified: filling the form does not complete the application";
    }
    const submission = actions.findLast(
      (a) => a.request.type === "submit_application" && a.outcome === "succeeded",
    );
    try {
      const proof = record(JSON.parse(submission?.result ?? "null"));
      if (
        proof.kind === "application_verification" &&
        proof.complete === true &&
        proof.jobId === task.application.jobId &&
        typeof proof.reference === "string" &&
        newApplicationReference(submission?.binding, proof.reference) &&
        typeof proof.url === "string" &&
        new URL(proof.url).origin === new URL(task.application.jobUrl).origin
      )
        return null;
    } catch {
      /* A filled form or an unrelated receipt is not submission evidence. */
    }
    return "application_submission_unverified: filling the form does not complete the application";
  }
  const plan = savedFormPlan(actions);
  if (!plan)
    return needsForm(goal, task)
      ? "form_plan_required: declare every requested field before completion"
      : null;
  if (
    task?.requiredFields.some(
      (expected) =>
        !plan.fields.some((field) => field.field === expected.field && field.value === expected.value),
    )
  )
    return "form_contract_incomplete: the execution plan omits or changes a required field";
  const last = actions.findLast((a) => a.request.type !== "extract" && a.request.type !== "wait");
  if (last?.request.type !== "verify_form" || last.outcome !== "succeeded")
    return "form_verification_required: verify the entire saved field plan after the last edit";
  try {
    const result = record(JSON.parse(last.result ?? "null"));
    if (
      result.kind === "form_verification" &&
      result.complete === true &&
      result.count === plan.fields.length
    )
      return null;
  } catch {
    /* No receipt is not proof. */
  }
  return "form_incomplete: requested fields remain unverified";
}
