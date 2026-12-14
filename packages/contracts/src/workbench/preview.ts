import { nonnegative, RuntimeError, record, text, uuid } from "./index.ts";

export interface PreviewPart {
  messageId: string;
  sequence: number;
  kind: "text" | "final";
  state: "streaming" | "ended";
  text: string;
}
export interface PreviewMessage extends PreviewPart {
  runId: string;
  epoch: number;
}
export function parsePreview(value: unknown): PreviewMessage {
  const input = record(value);
  if (input.kind !== "text" && input.kind !== "final") throw new RuntimeError("invalid_preview", 400);
  if (input.state !== "streaming" && input.state !== "ended") throw new RuntimeError("invalid_preview", 400);
  return {
    runId: uuid(input.runId),
    epoch: nonnegative(input.epoch),
    messageId: text(input.messageId, 160),
    sequence: nonnegative(input.sequence),
    kind: input.kind,
    state: input.state,
    text: text(input.text, 12000),
  };
}
export function mergePreview(messages: PreviewMessage[], incoming: PreviewMessage): PreviewMessage[] {
  const index = messages.findIndex(
    (m) => m.runId === incoming.runId && m.epoch === incoming.epoch && m.messageId === incoming.messageId,
  );
  if (index < 0) return [...messages, incoming];
  const previous = messages[index];
  if (
    !previous ||
    incoming.sequence <= previous.sequence ||
    previous.state === "ended" ||
    previous.kind !== incoming.kind ||
    !incoming.text.startsWith(previous.text)
  )
    return messages;
  return messages.map((m, i) => (i === index ? incoming : m));
}
