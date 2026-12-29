import type { Action, BrowserAction, Reconciliation, ToolReceipt } from "@pba/contracts/workbench";

export function resolution(action: Action, records: Reconciliation[]) {
  return records.findLast((r) => r.actionId === action.id);
}
export function unresolved(action: Action, records: Reconciliation[]): boolean {
  return (
    action.phase === "dispatching" ||
    (action.outcome === "unknown" &&
      (!resolution(action, records) || resolution(action, records)?.conclusion === "unknown"))
  );
}

export function actionReceipt(action: Action, verified?: Reconciliation): ToolReceipt {
  const reconciled = action.outcome === "unknown" && verified && verified.conclusion !== "unknown";
  return {
    actionId: action.id,
    state: !action.outcome || (action.outcome === "unknown" && !reconciled) ? "waiting" : "done",
    result: reconciled
      ? `${verified.source === "human" ? "Human" : "System"} verified ${verified.conclusion}: ${verified.evidence.join("; ")}. Do not replay this action.`
      : (action.result ?? "waiting_for_permission"),
    isError: action.outcome !== "succeeded" && verified?.conclusion !== "occurred",
  };
}

export function sameRequest(a: BrowserAction, b: BrowserAction): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "navigate") return b.type === "navigate" && a.url === b.url;
  if (b.type === "navigate") return false;
  if (a.type === "open_tab") return b.type === "open_tab" && a.url === b.url;
  if (b.type === "open_tab") return false;
  if (a.type === "switch_tab") return b.type === "switch_tab" && a.tabId === b.tabId;
  if (b.type === "switch_tab") return false;
  if (a.type === "close_tab") return b.type === "close_tab" && a.tabId === b.tabId;
  if (b.type === "close_tab") return false;
  if (a.type === "read_page")
    return b.type === "read_page" && a.offset === b.offset && a.hash === b.hash && a.url === b.url;
  if (a.type === "wait") return b.type === "wait";
  if (a.type === "scroll") return b.type === "scroll" && a.direction === b.direction;
  if (a.type === "chat_send") return b.type === "chat_send" && a.turnId === b.turnId && a.text === b.text;
  if (a.type === "form_plan")
    return (
      b.type === "form_plan" &&
      a.fields.length === b.fields.length &&
      a.fields.every(
        (field, index) =>
          field.field === b.fields[index]?.field &&
          field.value === b.fields[index]?.value &&
          JSON.stringify(field.dependsOn ?? []) === JSON.stringify(b.fields[index]?.dependsOn ?? []),
      )
    );
  if (a.type === "fill_section")
    return b.type === "fill_section" && JSON.stringify(a.fields) === JSON.stringify(b.fields);
  if (a.type === "verify_application") return b.type === "verify_application";
  if (a.type === "upload_file" && (b.type !== "upload_file" || a.fileId !== b.fileId)) return false;
  if (a.type === "verify_form") return b.type === "verify_form";
  if (!("target" in b)) return false;
  if (a.type === "select_option" && (b.type !== "select_option" || a.text !== b.text)) return false;
  if (a.type === "set_checked" && (b.type !== "set_checked" || a.checked !== b.checked)) return false;
  if (a.type === "fill" && (b.type !== "fill" || a.text !== b.text)) return false;
  return (
    a.target.observationId === b.target.observationId &&
    a.target.documentId === b.target.documentId &&
    a.target.frameId === b.target.frameId &&
    a.target.elementId === b.target.elementId
  );
}
