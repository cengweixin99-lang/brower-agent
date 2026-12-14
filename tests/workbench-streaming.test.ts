import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { workbenchServer } from "../apps/api/src/workbench/server.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";

test("live SSE previews are authorized, fenced, transient and do not complete a run", async () => {
  assert.ok(process.env.DATABASE_URL);
  const store = new WorkbenchStore(process.env.DATABASE_URL, `wb_stream_${randomUUID().replaceAll("-", "")}`);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const previousToken = process.env.PBA_WORKBENCH_TOKEN;
  const token = randomUUID();
  process.env.PBA_WORKBENCH_TOKEN = token;
  const server = workbenchServer(runtime);
  const abort = new AbortController();
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  try {
    const profile = await runtime.createProfile(meta(), "stream fixture");
    const id = await runtime.createConversation(meta(), profile, "stream");
    const runId = await runtime.message(id, meta((await runtime.view(id)).conversation.version), "read page");
    const execution = await runtime.start(runId);
    assert.ok(execution);
    const url = await server.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${url}/conversations/${id}/stream`, { signal: abort.signal });
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = response.body?.getReader();
    assert.ok(reader);
    const decoder = new TextDecoder();
    assert.match(decoder.decode((await reader.read()).value), /event: reset/);
    let sequence = 0;
    const publish = (text: string, authorization = `Bearer ${token}`) =>
      server.inject({
        method: "POST",
        url: "/internal/preview",
        headers: { authorization },
        payload: {
          runId,
          epoch: execution.run.epoch,
          messageId: "message/0",
          sequence: ++sequence,
          kind: "text",
          state: "streaming",
          text,
        },
      });
    assert.equal((await publish("denied", "Bearer wrong")).statusCode, 401);
    for (const text of ["正在读取", "正在读取网页说明"]) {
      assert.equal((await publish(text)).statusCode, 200);
      const chunk = decoder.decode((await reader.read()).value);
      assert.match(chunk, /event: preview/);
      assert.ok(chunk.includes(text));
    }
    const replayAbort = new AbortController();
    try {
      const replay = await fetch(`${url}/conversations/${id}/stream`, { signal: replayAbort.signal });
      const replayReader = replay.body?.getReader();
      assert.ok(replayReader);
      let chunks = "";
      while (!chunks.includes("正在读取网页说明"))
        chunks += decoder.decode((await replayReader.read()).value);
      assert.match(chunks, /message\/0/);
      replayAbort.abort();
      await replayReader.cancel().catch(() => {});
    } finally {
      replayAbort.abort();
    }
    const view = await runtime.view(id);
    assert.equal(view.runs[0]?.status, "running");
    assert.equal(view.messages.filter((m) => m.role === "assistant").length, 0);
    await runtime.stop(runId, meta(view.conversation.version));
    assert.equal((await publish("late output")).statusCode, 409);
    abort.abort();
    await reader.cancel().catch(() => {});
  } finally {
    abort.abort();
    await server.close();
    await store.pool.query(`DROP SCHEMA ${store.schema} CASCADE`);
    await store.close();
    if (previousToken === undefined) delete process.env.PBA_WORKBENCH_TOKEN;
    else process.env.PBA_WORKBENCH_TOKEN = previousToken;
  }
});
