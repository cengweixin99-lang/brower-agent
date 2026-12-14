import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { replyTimeline } from "../apps/web/src/workbench/streaming-model.ts";
import { previewPublisher } from "../apps/worker/src/workbench/preview.ts";
import type { ConversationView } from "../packages/contracts/src/workbench/index.ts";
import { mergePreview, type PreviewMessage } from "../packages/contracts/src/workbench/preview.ts";

const first: PreviewMessage = {
  runId: "r",
  epoch: 1,
  messageId: "one",
  sequence: 1,
  kind: "text",
  state: "streaming",
  text: "正在",
};
test("snapshots append within one message and never overwrite another or regress on replay", () => {
  let parts = mergePreview([], first);
  parts = mergePreview(parts, { ...first, sequence: 2, text: "正在读取" });
  const stable = parts;
  for (const update of [first, { ...first, sequence: 3, text: "不一样" }])
    assert.equal(mergePreview(parts, update), stable);
  parts = mergePreview(parts, { ...first, messageId: "two", text: "报告", kind: "final" });
  assert.deepEqual(
    parts.map((p) => p.text),
    ["正在读取", "报告"],
  );
  parts = mergePreview(parts, { ...parts[0], ...first, sequence: 3, text: "正在读取", state: "ended" });
  assert.equal(mergePreview(parts, { ...first, sequence: 4, text: "正在读取其他" }), parts);
});
test("paused and offline previews remain visible; completion promotes same bubble without duplicate report", () => {
  const view: Pick<ConversationView, "messages" | "runs"> = {
    messages: [
      { id: "u", workspaceId: "w", conversationId: "c", runId: "r", sequence: 1, role: "user", text: "读取" },
    ],
    runs: [
      {
        id: "r",
        workspaceId: "w",
        conversationId: "c",
        sessionId: "s",
        goal: "读取",
        status: "running",
        epoch: 1,
        summary: "",
        reason: null,
        error: null,
        steps: 0,
        control: null,
        restoreCheckpoint: false,
      },
    ],
  };
  const parts = [first, { ...first, messageId: "final", kind: "final" as const, text: "报告" }];
  const before = replyTimeline(view, parts, true);
  assert.match(before[1]?.label ?? "", /连接恢复中/);
  const run = view.runs[0];
  assert.ok(run);
  run.status = "suspended";
  assert.deepEqual(
    replyTimeline(view, parts, false).map((b) => b.text),
    before.map((b) => b.text),
  );
  run.status = "completed";
  run.summary = "报告全文";
  const user = view.messages[0];
  assert.ok(user);
  view.messages.push({ ...user, id: "a", sequence: 2, role: "assistant", text: run.summary });
  const after = replyTimeline(view, parts, false);
  assert.equal(after.length, 3);
  assert.equal(after[2]?.key, before[2]?.key);
  assert.equal(after[2]?.text, "报告全文");
  assert.equal(after[2]?.temporary, false);
});
test("publisher drains fast final turns and coalesces only matching message IDs", async () => {
  const received: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push(JSON.parse(body));
    response.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const publisher = previewPublisher(`http://127.0.0.1:${address.port}`, "test", "r", 1);
  try {
    publisher.update(first);
    publisher.update({ ...first, sequence: 2, text: "正在读取", state: "ended" });
    publisher.update({ ...first, messageId: "final", kind: "final", text: "报告", state: "ended" });
    await publisher.close();
    assert.deepEqual(received, [
      { ...first, sequence: 2, text: "正在读取", state: "ended" },
      { ...first, messageId: "final", kind: "final", text: "报告", state: "ended" },
    ]);
  } finally {
    await publisher.close();
    server.close();
    await once(server, "close");
  }
});
