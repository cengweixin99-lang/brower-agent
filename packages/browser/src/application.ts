import type { ApplicationTarget, AuthorizedAttachment, TaskContract } from "@pba/contracts/workbench";
import { RuntimeError } from "@pba/contracts/workbench";
import type { ElementHandle, Page } from "playwright";

export function applicationOrigin(page: Page, target: ApplicationTarget) {
  if (new URL(page.url()).origin !== new URL(target.jobUrl).origin)
    throw new RuntimeError("application_origin_changed");
}
export async function applicationForm(
  page: Page,
  target: ApplicationTarget,
  element: ElementHandle<Element>,
) {
  applicationOrigin(page, target);
  const actual = new URL(page.url()),
    expected = new URL(target.jobUrl);
  actual.hash = "";
  expected.hash = "";
  if (actual.href !== expected.href) throw new RuntimeError("application_page_mismatch");
  const matches = await element.evaluate((node, t) => {
    const forms = Array.from(document.querySelectorAll(t.formSelector)).filter((f) => f.checkVisibility());
    return (
      forms.length === 1 && forms[0]?.contains(node) && forms[0].getAttribute(t.jobAttribute) === t.jobId
    );
  }, target);
  if (!matches) throw new RuntimeError("application_job_mismatch");
}
export async function acceptedAttachments(page: Page, task?: TaskContract) {
  const result: { id: string; accepted: boolean }[] = [];
  for (const file of task?.attachments ?? []) {
    if (!task?.application) throw new RuntimeError("application_contract_required");
    if (new URL(page.url()).origin !== new URL(task.application.jobUrl).origin) {
      result.push({ id: file.id, accepted: false });
      continue;
    }
    const accepted = await page.locator(file.acceptedSelector).evaluateAll((nodes, name) => {
      const visible = nodes.filter((n) => n.checkVisibility());
      return visible.length === 1 && visible[0]?.textContent?.trim() === name;
    }, file.name);
    result.push({ id: file.id, accepted: Boolean(accepted) });
  }
  return result;
}
export async function applicationReceipt(page: Page, task?: TaskContract) {
  if (!task?.application) throw new RuntimeError("application_contract_required");
  if (new URL(page.url()).origin !== new URL(task.application.jobUrl).origin) return null;
  const target = task.application;
  return page.locator(target.receiptSelector).evaluateAll((nodes, t) => {
    const visible = nodes.filter((n) => n.checkVisibility() && n.getAttribute(t.jobAttribute) === t.jobId);
    const reference = visible.length === 1 ? visible[0]?.getAttribute(t.referenceAttribute)?.trim() : null;
    return reference && reference.length <= 200 ? { jobId: t.jobId, reference, url: location.href } : null;
  }, target);
}
export interface UploadPayload {
  file: AuthorizedAttachment;
  buffer: Buffer;
}

export async function applicationBaseline(page: Page, task?: TaskContract): Promise<string[]> {
  if (!task?.application) throw new RuntimeError("application_contract_required");
  applicationOrigin(page, task.application);
  return page.locator(task.application.receiptSelector).evaluateAll((nodes, t) => {
    // Include hidden receipts: revealing a previous success is not a new application.
    const references = nodes
      .filter((n) => n.getAttribute(t.jobAttribute) === t.jobId)
      .map((n) => n.getAttribute(t.referenceAttribute)?.trim() ?? "")
      .filter(Boolean);
    if (references.length > 100 || references.some((r) => r.length > 200))
      throw new Error("application_receipt_baseline_invalid");
    return [...new Set(references)].sort();
  }, task.application);
}
