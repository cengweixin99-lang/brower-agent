import { isDeepStrictEqual } from "node:util";
import type { ToolReceipt } from "@pba/contracts/workbench";
import { actionReceipt, resolution } from "../domain/actions.ts";
import type { Transaction } from "../ports/store.ts";

export function isToolResult(value: unknown): value is Record<string, unknown> & { toolCallId: string } {
  return (
    !!value &&
    typeof value === "object" &&
    "role" in value &&
    value.role === "toolResult" &&
    "toolCallId" in value &&
    typeof value.toolCallId === "string"
  );
}

function receiptFields(receipt: ToolReceipt) {
  return {
    details: { actionId: receipt.actionId },
    isError: receipt.isError,
    content: [{ type: "text", text: receipt.result }],
  };
}

export function matchesReceipt(message: Record<string, unknown>, receipt: ToolReceipt): boolean {
  const fields = receiptFields(receipt);
  return (
    receipt.state === "done" &&
    message.toolName === "browser_action" &&
    message.isError === fields.isError &&
    isDeepStrictEqual(message.details, fields.details) &&
    isDeepStrictEqual(message.content, fields.content)
  );
}

// Older checkpoints could acknowledge a settled action with Pi's synthetic
// cancellation error. Repair the transcript in place in the restored history,
// preserving all later turns and never dispatching a browser operation.
export async function restoreReceipts(tx: Transaction, runId: string, messages: unknown[]) {
  const cancelled = messages
    .filter(isToolResult)
    .filter(
      (m) =>
        m.toolName === "browser_action" &&
        m.isError === true &&
        !(m.details && typeof m.details === "object" && "actionId" in m.details),
    );
  if (!cancelled.length) return messages;
  const actions = new Map(
    (await tx.list("actions"))
      .filter((a) => a.runId === runId && !a.replyPending)
      .map((a) => [a.toolCallId, a]),
  );
  const replacements = new Map<unknown, unknown>();
  for (const message of cancelled) {
    const action = actions.get(message.toolCallId);
    if (!action) continue;
    const verified =
      action.outcome === "unknown" ? resolution(action, await tx.list("reconciliations")) : undefined;
    const receipt = actionReceipt(action, verified);
    if (receipt.state === "done") replacements.set(message, { ...message, ...receiptFields(receipt) });
  }
  return messages.map((message) => replacements.get(message) ?? message);
}
