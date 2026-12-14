import type { FormExpectation } from "./forms.ts";
import { type ActionBinding, RuntimeError, record, text } from "./index.ts";

export interface FieldEvidence {
  field: string;
  status: "verified" | "missing" | "ambiguous" | "invalid" | "pending";
  reason: string | null;
  observationId: string;
}
export interface FormExecution {
  url: string;
  observationId: string;
  stage:
    | "application_setup_required"
    | "filling"
    | "filled"
    | "attachments_pending"
    | "ready_to_submit"
    | "submission_pending"
    | "submitted";
  fields: FieldEvidence[];
  attachments: { id: string; accepted: boolean }[];
  submission?: { actionId: string; jobId: string; reference: string; url: string };
}
export interface AuthorizedAttachment {
  id: string;
  field: string;
  path: string;
  name: string;
  sha256: string;
  mimeType: string;
  // Visible site acknowledgement must exactly name the file. An input's
  // FileList alone does not prove an asynchronous upload was accepted.
  acceptedSelector: string;
}
export interface ApplicationTarget {
  jobUrl: string;
  jobId: string;
  submitLabel: string;
  formSelector: string;
  receiptSelector: string;
  jobAttribute: string;
  referenceAttribute: string;
}
export function parseAttachment(value: unknown): AuthorizedAttachment {
  const v = record(value);
  const path = text(v.path, 4096),
    name = text(v.name, 200),
    sha256 = text(v.sha256, 64);
  if (!path.startsWith("/") || /[\\/]/.test(name) || !/^[a-f0-9]{64}$/.test(sha256))
    throw new RuntimeError("invalid_attachment");
  const mimeType = text(v.mimeType, 100);
  if (
    ![
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/msword",
      "text/plain",
    ].includes(mimeType)
  )
    throw new RuntimeError("unsupported_attachment_type");
  return {
    id: text(v.id, 100),
    field: text(v.field, 300),
    path,
    name,
    sha256,
    mimeType,
    acceptedSelector: text(v.acceptedSelector, 500),
  };
}
export function parseApplicationTarget(value: unknown): ApplicationTarget {
  const v = record(value),
    url = new URL(text(v.jobUrl, 4096));
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password)
    throw new RuntimeError("invalid_job_url");
  const jobAttribute = text(v.jobAttribute, 100),
    referenceAttribute = text(v.referenceAttribute, 100);
  if (![jobAttribute, referenceAttribute].every((s) => /^[a-z][a-z0-9-]*$/.test(s)))
    throw new RuntimeError("invalid_receipt_attribute");
  return {
    jobUrl: url.href,
    jobId: text(v.jobId, 200),
    submitLabel: text(v.submitLabel, 200),
    formSelector: text(v.formSelector, 500),
    receiptSelector: text(v.receiptSelector, 500),
    jobAttribute,
    referenceAttribute,
  };
}
// Stable logical field names survive new observation IDs. Dependencies are
// resolved before execution; missing/cyclic declarations never cause writes.
export function orderedFields(fields: FormExpectation[]): FormExpectation[] {
  const result: FormExpectation[] = [],
    visiting = new Set<string>(),
    seen = new Set<string>();
  const visit = (field: FormExpectation) => {
    if (seen.has(field.field)) return;
    if (visiting.has(field.field)) throw new RuntimeError("form_dependency_cycle");
    visiting.add(field.field);
    for (const key of field.dependsOn ?? []) {
      const dependency = fields.find((f) => f.field === key);
      if (!dependency) throw new RuntimeError("form_dependency_missing");
      visit(dependency);
    }
    visiting.delete(field.field);
    seen.add(field.field);
    result.push(field);
  };
  fields.forEach(visit);
  return result;
}

export function newApplicationReference(
  binding: ActionBinding | null | undefined,
  reference: string,
): boolean {
  try {
    const baseline: unknown = JSON.parse(binding?.receiptBaseline ?? "null");
    return (
      Array.isArray(baseline) &&
      baseline.every((r) => typeof r === "string") &&
      !!reference.trim() &&
      !baseline.includes(reference)
    );
  } catch {
    return false;
  }
}
