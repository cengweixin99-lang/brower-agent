import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { type ContextSummary, record, text } from "@pba/contracts/workbench";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
export function prefixHash(messages: Message[]): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(messages)))
    .digest("hex");
}
export function parseSummary(
  value: string,
  allowedSources: Set<string>,
): Pick<ContextSummary, "findings" | "openQuestions" | "nextSteps"> {
  const parsed = record(JSON.parse(value.replace(/^```(?:json)?\s*|\s*```$/g, "")));
  if (!Array.isArray(parsed.findings) || parsed.findings.length > 32) throw new Error("invalid_summary");
  const findings = parsed.findings.map((f) => {
    const item = record(f);
    if (!Array.isArray(item.sourceIds) || item.sourceIds.length > 20)
      throw new Error("invalid_summary_sources");
    const sourceIds = item.sourceIds.map((id) => {
      const source = text(id, 100);
      if (!allowedSources.has(source)) throw new Error("invalid_summary_source");
      return source;
    });
    return { text: text(item.text, 800), sourceIds };
  });
  const strings = (value: unknown) => {
    if (!Array.isArray(value) || value.length > 16) throw new Error("invalid_summary");
    return value.map((v) => text(v, 500));
  };
  const result = {
    findings,
    openQuestions: strings(parsed.openQuestions),
    nextSteps: strings(parsed.nextSteps),
  };
  if (JSON.stringify(result).length > 10000) throw new Error("summary_too_large");
  return result;
}

// Cut only after complete assistant/tool batches; the newest batch always stays.
export function messageGroups(messages: Message[]): { start: number; end: number }[] {
  const groups: { start: number; end: number }[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "toolResult") continue;
    let end = i + 1;
    if (message.role === "assistant") {
      const ids = message.content.filter((p) => p.type === "toolCall").map((p) => p.id);
      while (messages[end]?.role === "toolResult") end++;
      if (
        ids.some(
          (id) => !messages.slice(i + 1, end).some((m) => m.role === "toolResult" && m.toolCallId === id),
        )
      )
        break;
    }
    groups.push({ start: i, end });
    i = end - 1;
  }
  return groups;
}
