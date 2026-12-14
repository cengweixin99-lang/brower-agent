import type { PreviewMessage } from "@pba/contracts/preview";
import type { ConversationView } from "@pba/contracts/workbench";

export interface ReplyBubble {
  key: string;
  runId: string;
  role: "user" | "assistant";
  text: string;
  label: string;
  temporary: boolean;
}
export function replyTimeline(
  view: Pick<ConversationView, "messages" | "runs">,
  previews: PreviewMessage[],
  offline: boolean,
): ReplyBubble[] {
  const result: ReplyBubble[] = [];
  const inserted = new Set<string>();
  function append(runId: string) {
    if (inserted.has(runId)) return;
    inserted.add(runId);
    const run = view.runs.find((r) => r.id === runId);
    if (!run) return;
    const parts = previews.filter((p) => p.runId === runId && p.epoch <= run.epoch);
    const final = parts.findLast((p) => p.epoch === run.epoch && p.kind === "final");
    for (const part of parts) {
      const confirmed =
        run.status === "completed" &&
        part === final &&
        run.summary.startsWith(part.text) &&
        view.messages.some((m) => m.runId === runId && m.role === "assistant" && m.text === run.summary);
      const current = run.status === "running" && part.epoch === run.epoch;
      result.push({
        key: `${runId}/${part.epoch}/${part.messageId}`,
        runId,
        role: "assistant",
        text: confirmed ? run.summary : part.text,
        temporary: !confirmed,
        label: confirmed
          ? "Agent · 已完成"
          : `${part.kind === "final" ? "Agent · 报告草稿" : "Agent · 执行过程"} · ${
              current
                ? offline
                  ? "连接恢复中"
                  : part.state === "streaming"
                    ? "生成中"
                    : "本段已生成"
                : run.status === "suspended"
                  ? "已暂停"
                  : run.status === "stopped"
                    ? "已停止"
                    : "已结束"
            } · 未确认完成`,
      });
    }
  }
  for (const [index, message] of view.messages.entries()) {
    const run = view.runs.find((r) => r.id === message.runId);
    const final = previews.findLast(
      (p) => p.runId === run?.id && p.epoch === run.epoch && p.kind === "final",
    );
    const promoted =
      message.role === "assistant" &&
      run?.status === "completed" &&
      message.text === run.summary &&
      final &&
      message.text.startsWith(final.text);
    if (promoted) append(message.runId);
    else
      result.push({
        key: message.id,
        runId: message.runId,
        role: message.role,
        text: message.text,
        label: message.role === "user" ? "你" : "Agent",
        temporary: false,
      });
    if (!view.messages.slice(index + 1).some((m) => m.runId === message.runId)) append(message.runId);
  }
  return result;
}
