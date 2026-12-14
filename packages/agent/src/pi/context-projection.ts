import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { BrowserAction, PageState } from "@pba/contracts/workbench";
import { providerPage } from "./workbench-context.ts";

export function lastBrowserAction(messages: Message[]): BrowserAction["type"] | "search" | undefined {
  for (const message of messages.toReversed()) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "toolCall" || part.name !== "browser_action") continue;
      const action = part.arguments.action;
      if (
        action &&
        typeof action === "object" &&
        !Array.isArray(action) &&
        "type" in action &&
        typeof action.type === "string"
      )
        return action.type as BrowserAction["type"] | "search";
    }
  }
  return undefined;
}
export function projectPage(page: PageState, action: ReturnType<typeof lastBrowserAction>, limit = 24) {
  const projected = providerPage(page);
  if (page.chat) return projected;
  // This is driven by actual tools, never keywords in the user's goal.
  const reading = action === "read_page";
  const searching = action === "search" || (action === "navigate" && /bing\.com\/search/.test(page.url));
  const size = reading || searching ? 0 : limit;
  if (page.formState) {
    const verified = new Set(
      page.formState.fields.filter((f) => f.status === "verified").map((f) => f.field),
    );
    const pending = projected.elements.filter(
      (e) =>
        !e.control ||
        ![e.control.key, e.control.label, e.name.replace(/\*/g, "").trim()].some(
          (key) => key !== undefined && verified.has(key),
        ),
    );
    projected.elements = pending.concat(projected.elements.filter((e) => !pending.includes(e)));
  }
  projected.elements = projected.elements.slice(0, size);
  const length = reading || searching ? 0 : 2000;
  projected.text = projected.text.slice(0, length);
  projected.truncated =
    projected.truncated ||
    projected.elements.length < page.elements.length ||
    projected.text.length < page.text.length;
  return projected;
}
export function compactProgress(actions: { type: string; outcome: string | null; result: string | null }[]) {
  return actions.map((a) => {
    let result: unknown = a.result;
    try {
      const value: unknown = JSON.parse(a.result ?? "null");
      if (value && typeof value === "object" && "kind" in value && value.kind === "article_chunk") {
        const { text: _text, ...metadata } = value as Record<string, unknown>;
        result = metadata;
      }
    } catch {
      /* Preserve a bounded receipt, with explicit truncation. */
    }
    if (typeof result === "string" && result.length > 600)
      result = `${result.slice(0, 600)} [receipt abbreviated]`;
    return { ...a, result };
  });
}

// Only superseded form tool pairs are replaced by structured live field state.
// Research receipts, calculations and ordered user instructions stay intact.
export function formTranscript(messages: Message[], keep = 6): Message[] {
  const formTypes = new Set([
    "form_plan",
    "fill_section",
    "fill",
    "select_option",
    "set_checked",
    "verify_form",
  ]);
  const disposable = new Set<Message>();
  const pairs: Message[][] = [];
  for (let i = 0; i < messages.length - 1; i++) {
    const call = messages[i],
      result = messages[i + 1];
    if (call?.role !== "assistant" || result?.role !== "toolResult") continue;
    const tools = call.content.filter((p) => p.type === "toolCall");
    const tool = tools[0];
    const action = tool?.arguments.action;
    if (
      tools.length !== 1 ||
      tool?.name !== "browser_action" ||
      result.toolCallId !== tool.id ||
      !action ||
      typeof action !== "object" ||
      Array.isArray(action) ||
      !("type" in action) ||
      typeof action.type !== "string" ||
      !formTypes.has(action.type)
    )
      continue;
    pairs.push([call, result]);
  }
  for (const pair of pairs.slice(0, Math.max(0, pairs.length - keep)))
    for (const m of pair) disposable.add(m);
  return messages.filter((m) => !disposable.has(m));
}

// Prune superseded passive viewport/polling tool pairs (scroll, wait, inspect_page)
// beyond the most recent few turns so long scrolling/waiting tasks do not bloat tokens.
export function prunePassiveTranscript(messages: Message[], keep = 3): Message[] {
  const disposable = new Set<Message>();
  const pairs: Message[][] = [];
  for (let i = 0; i < messages.length - 1; i++) {
    const call = messages[i],
      result = messages[i + 1];
    if (call?.role !== "assistant" || result?.role !== "toolResult") continue;
    const tools = call.content.filter((p) => p.type === "toolCall");
    const tool = tools[0];
    if (tools.length !== 1 || !tool || result.toolCallId !== tool.id) continue;
    const isInspect = tool.name === "inspect_page" || tool.name === "capture_screenshot";
    const action = tool.name === "browser_action" ? tool.arguments.action : null;
    const isPassiveBrowser =
      action &&
      typeof action === "object" &&
      !Array.isArray(action) &&
      "type" in action &&
      (action.type === "scroll" || action.type === "wait");
    if (!isInspect && !isPassiveBrowser) continue;
    pairs.push([call, result]);
  }
  for (const pair of pairs.slice(0, Math.max(0, pairs.length - keep)))
    for (const m of pair) disposable.add(m);
  return messages.filter((m) => !disposable.has(m));
}

// Keep raw ImageContent only on the latest screenshot turn(s) in live context.
export function pruneOldScreenshots(messages: Message[], keepLatest = 1): Message[] {
  const imageIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m && "content" in m && Array.isArray(m.content) && m.content.some((part) => part.type === "image")) {
      imageIndices.push(i);
    }
  }
  if (imageIndices.length <= keepLatest) return messages;
  const keepSet = new Set(imageIndices.slice(-keepLatest));
  return messages.map((m, i) => {
    if (keepSet.has(i) || !("content" in m) || !Array.isArray(m.content)) return m;
    if (!m.content.some((part) => part.type === "image")) return m;
    return {
      ...m,
      content: m.content.map((part) =>
        part.type === "image"
          ? { type: "text" as const, text: "[earlier viewport screenshot omitted]" }
          : part,
      ),
    } as Message;
  });
}

// Never persist large base64 viewport images into durable PostgreSQL checkpoints.
export function stripCheckpointImages(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((m) => {
    if (!("content" in m) || !Array.isArray(m.content)) return m;
    if (!m.content.some((part) => part.type === "image")) return m;
    return {
      ...m,
      content: m.content.map((part) =>
        part.type === "image"
          ? { type: "text" as const, text: "[viewport screenshot omitted from checkpoint]" }
          : part,
      ),
    } as AgentMessage;
  });
}
