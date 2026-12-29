import { createMockPiModel } from "@pba/agent/testing";
import type { PageState } from "@pba/contracts/workbench";

type ProjectedMockPage = Omit<PageState, "elements"> & {
  elements?: PageState["elements"];
  tree?: string;
};

function findMockTarget(
  page: ProjectedMockPage,
  name: string,
  role?: string,
): { ref: string } | { target: Record<string, string> } | null {
  const fromElements = page.elements?.find((e) => e.name === name && (!role || e.role === role));
  if (fromElements) {
    return {
      target: {
        observationId: fromElements.target.observationId,
        documentId: fromElements.target.documentId,
        frameId: fromElements.target.frameId,
        elementId: fromElements.target.elementId,
      },
    };
  }
  if (!page.tree) return null;
  const quoted = JSON.stringify(name);
  for (const line of page.tree.split("\n")) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("- ")) continue;
    const prefix = role ? `- ${role} ${quoted} [` : ` ${quoted} [`;
    if (role ? !trimmed.startsWith(prefix) : !trimmed.includes(prefix)) continue;
    const match = /\bref=(e\d+)\b/.exec(trimmed);
    if (match?.[1]) return { ref: match[1] };
  }
  return null;
}

// Explicit fixture provider. This tests Pi/tool plumbing, not model intelligence.
export function workbenchMock(origin: string, chatPath = "/chat") {
  return createMockPiModel(async (transcript, signal) => {
    const current = transcript.messages.findLast(
      (m) =>
        m.role === "user" && typeof m.content === "string" && m.content.startsWith("Current workspace:\n"),
    );
    if (current?.role !== "user" || typeof current.content !== "string")
      throw new Error("missing_observation");
    const { goal, page, progress } = JSON.parse(current.content.slice(current.content.indexOf("\n") + 1)) as {
      goal: string;
      page: ProjectedMockPage;
      progress: { actions: { type: string; outcome: string | null; result: string | null }[] };
    };
    const finish = (summary: string) => ({
      tool: "finish_task",
      args: { summary },
    });
    if (goal.startsWith("三轮聊天")) {
      if (!page.chat)
        return {
          tool: "browser_action",
          args: { action: { type: "navigate", url: `${origin}${chatPath}` } },
        };
      const turns = page.progress?.turns ?? [];
      if (!turns.length)
        return {
          tool: "chat_plan",
          args: {
            questions: [
              "如何设计浏览器 Agent 的观察层？",
              "如何保证发送动作不重复？",
              "如何验证每轮收到完整回复？",
            ],
          },
        };
      if (goal.includes("提前完成")) return finish("模拟模型错误声明：三轮已完成");
      if (goal.includes("重复滚动"))
        return { tool: "browser_action", args: { action: { type: "scroll", direction: "down" } } };
      const next = turns.find((t) => t.status !== "verified");
      if (!next)
        return finish(`已核实 ${turns.length} 轮实际发送及完整回复：${turns.map((t) => t.reply).join("\n")}`);
      if (next.status !== "pending") return { tool: "browser_action", args: { action: { type: "wait" } } };
      if (page.chat.draft !== next.question) {
        const field = findMockTarget(page, "向 ChatGPT 提问", "textbox");
        if (!field) throw new Error("chat_composer_missing");
        return {
          tool: "browser_action",
          args: { action: { type: "fill", ...field, text: next.question } },
        };
      }
      return {
        tool: "browser_action",
        args: { action: { type: "chat_send", turnId: next.id, text: next.question } },
      };
    }
    if (goal === "恢复慢导航") {
      const last = transcript.messages.findLast((m) => m.role === "toolResult");
      if (last) return finish("已核实慢导航回执，未重复打开网页。");
      return { tool: "browser_action", args: { action: { type: "navigate", url: `${origin}/slow` } } };
    }
    if (goal.startsWith("权限测试")) {
      const last = transcript.messages.findLast((m) => m.role === "toolResult");
      const call = transcript.messages
        .flatMap((m) => (m.role === "assistant" ? m.content.filter((c) => c.type === "toolCall") : []))
        .at(-1);
      if ((call?.arguments.action as { type?: string } | undefined)?.type === "click") {
        if (!last || last.toolCallId !== call?.id) throw new Error("original_tool_result_missing");
        return finish(
          `原动作处理完成：${last.content
            .filter((c) => c.type === "text")
            .map((c) => c.text)
            .join("")}`,
        );
      }
      if (!page.url.endsWith("/permissions"))
        return {
          tool: "browser_action",
          args: { action: { type: "navigate", url: `${origin}/permissions` } },
        };
      const name = goal.slice("权限测试".length).trim();
      const button = findMockTarget(page, name, "button");
      if (!button) throw new Error("fixture_button_missing");
      return { tool: "browser_action", args: { action: { type: "click", ...button } } };
    }
    if (goal.includes("保持运行")) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { text: "已停止" };
    }
    if (!page.url.startsWith(origin) || (goal.includes("模拟登录") && !page.url.includes("/login")))
      return {
        tool: "browser_action",
        args: {
          action: { type: "navigate", url: `${origin}/${goal.includes("模拟登录") ? "login" : "editor"}` },
        },
      };
    if (goal.includes("模拟失败")) return { error: "fixture_model_failure" };
    if (goal.includes("模拟人工登录") && !page.text.includes("已登录"))
      return {
        tool: "request_handoff",
        args: { prompt: "请在右侧网页点击模拟登录，完成后点击继续执行。无需在对话中发送密码。" },
      };
    const field = findMockTarget(page, "草稿");
    if (!field) throw new Error("fixture_field_missing");
    const results = transcript.messages.filter((m) => m.role === "toolResult");
    const last = results.at(-1);
    const calls = transcript.messages.flatMap((m) =>
      m.role === "assistant" ? m.content.filter((c) => c.type === "toolCall") : [],
    );
    const latest = calls.at(-1);
    const action = latest?.arguments.action as { type?: string } | undefined;
    if (last && action?.type === "extract")
      return finish(
        `已核对当前网页：${last.content
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("")}。${page.text.includes("已登录") ? "登录态有效" : "尚未登录"}。网页已保留。`,
      );
    const waitingDraft = /填写后等待[：:\s]*(.+)/.exec(goal)?.[1];
    const draft = /填写草稿[：:\s]*(.+)/.exec(goal)?.[1] ?? waitingDraft;
    const alreadyFilled = progress.actions.some(
      (a) => a.type === "fill" && a.outcome === "succeeded" && a.result === draft,
    );
    // Restored transcripts now retain the original fill. Wait only in the
    // segment that performed it, not again after an explicit continuation.
    if (waitingDraft && action?.type === "fill" && !alreadyFilled) {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { text: "已中断，填写已完成" };
    }
    if (draft && action?.type !== "fill" && !alreadyFilled)
      return {
        tool: "browser_action",
        args: { action: { type: "fill", ...field, text: draft } },
      };
    return { tool: "browser_action", args: { action: { type: "extract", ...field } } };
  });
}
