import type { ChatSnapshot, ChatTurn } from "@pba/contracts/workbench";

// Pure evidence reducer. Never count historical replies, drafts, streaming
// fragments, another thread, or an assistant message after a different user.
export function verifyTurn(turn: ChatTurn, chat: ChatSnapshot, observationId: string, now: number) {
  if (turn.status === "pending" || turn.status === "verified") return;
  const matches = chat.messages.filter(
    (m) => m.role === "user" && !turn.baseline.includes(m.id) && m.text === turn.question.trim(),
  );
  if (matches.length !== 1) return;
  const user = matches[0];
  if (!user || (turn.userId && turn.userId !== user.id)) return;
  turn.userId = user.id;
  turn.status = "sent";
  const index = chat.messages.findIndex((m) => m.id === user.id);
  const reply = chat.messages[index + 1];
  if (
    reply?.role !== "assistant" ||
    turn.baseline.includes(reply.id) ||
    !reply.text ||
    !reply.complete ||
    chat.busy
  ) {
    turn.candidate = "";
    turn.candidateAt = 0;
    return;
  }
  const candidate = JSON.stringify([reply.id, reply.text]);
  if (turn.candidate !== candidate) {
    turn.candidate = candidate;
    turn.candidateAt = now;
    return;
  }
  if (now - turn.candidateAt < (chat.adapter === "chatgpt" ? 1000 : 250)) return;
  turn.status = "verified";
  turn.replyId = reply.id;
  turn.reply = reply.text;
  turn.evidence = [observationId, user.id, reply.id];
}
