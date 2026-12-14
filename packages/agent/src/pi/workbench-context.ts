import type { Message } from "@earendil-works/pi-ai";
import type { PageState } from "@pba/contracts/workbench";

export function providerPage(page: PageState): PageState {
  // For the supported ChatGPT dialog flow, the current conversation and composer can
  // advance it. Sidebar links/UUID targets are irrelevant, costly and private.
  // Keep the full observation in storage; restrict only the provider projection.
  const plannedChat =
    (page.chat?.adapter === "chatgpt" && page.chat.status === "ready") || page.chat?.adapter === "fixture";
  const elements = plannedChat
    ? page.elements.filter(
        (e) =>
          e.role === "textbox" ||
          (e.role === "button" &&
            /^(发送|发送提示|Send|Send prompt|停止生成|Stop generating|重试|Retry|登录|Log in)$/i.test(
              e.name.trim(),
            )),
      )
    : page.elements;
  return {
    ...page,
    ...(page.task?.attachments
      ? {
          task: {
            ...page.task,
            attachments: page.task.attachments.map((f) => ({ ...f, path: "[authorized file]" })),
          },
        }
      : {}),
    truncated: page.truncated || page.text.length > 6000,
    text: plannedChat
      ? "Current chat content and completion evidence are in chat and progress; unrelated page chrome omitted."
      : page.text.slice(0, 2000) +
        (page.text.length > 6000 ? "\n[omitted]\n" : "") +
        page.text.slice(2000).slice(-4000),
    // Keep all typed fields together: comboboxes are not textboxes. Otherwise
    // unrelated buttons crowd country/city and their option lists out of the
    // first provider page, making the model repeatedly inspect an unusable view.
    // On non-form pages, preserve natural DOM order across buttons and links so
    // purchase/product links (with hrefs) are not starved behind header buttons.
    elements: (page.formState
      ? elements
          .filter((e) => e.control || e.role === "textbox")
          .concat(elements.filter((e) => !e.control && e.role === "button"))
          .concat(elements.filter((e) => !e.control && e.role !== "textbox" && e.role !== "button"))
      : elements
          .filter((e) => e.control || e.role === "textbox")
          .concat(elements.filter((e) => !e.control && e.role !== "textbox"))
    )
      .slice(0, 100)
      .map((e) => ({
        ...e,
        name: e.name.slice(0, 200),
        ...(e.href ? { href: e.href.slice(0, 400) } : {}),
      })),
    ...(page.progress
      ? {
          progress: {
            ...page.progress,
            turns: page.progress.turns.map((t) => ({
              ...t,
              baseline: [],
              candidate: "",
              reply: t.reply.slice(0, 1500),
            })),
          },
        }
      : {}),
    chat: page.chat
      ? {
          ...page.chat,
          messages: page.chat.messages.slice(-12).map((m) => ({ ...m, text: m.text.slice(0, 1500) })),
        }
      : null,
  };
}

// Compact only the provider view. The durable transcript remains intact for
// original tool-call recovery. Never retain a tool result without its call.
export function recentToolPairs(messages: Message[], maxGroups = 10): Message[] {
  const groups: Message[][] = [];
  for (const message of messages) {
    if (message.role === "toolResult") {
      const last = groups.at(-1);
      if (
        last?.[0]?.role === "assistant" &&
        last[0].content.some((c) => c.type === "toolCall" && c.id === message.toolCallId)
      )
        last.push(message);
    } else groups.push([message]);
  }
  // Pi 1.5 carries instructions AND tool declarations in system messages.
  // They are ordered updates, not disposable conversation turns. Preserve all
  // of them in place, including removals; only age out ordinary message groups.
  const retained = new Set(groups.filter((group) => group[0]?.role !== "system").slice(-maxGroups));
  return groups
    .filter((group) => group[0]?.role === "system" || retained.has(group))
    .flat()
    .map((message) =>
      message.role === "toolResult"
        ? {
            ...message,
            content: message.content.map((c) =>
              c.type === "text"
                ? {
                    ...c,
                    text: c.text.startsWith('{"kind":"article_chunk"') ? c.text : c.text.slice(0, 2000),
                  }
                : c,
            ),
          }
        : message,
    );
}
