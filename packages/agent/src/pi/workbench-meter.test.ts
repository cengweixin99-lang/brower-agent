import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
} from "@earendil-works/pi-ai";
import type { TokenUsage } from "@pba/contracts/workbench";
import { createMockPiModel } from "./testing.ts";
import { inputReservation, type ModelCallPort, meteredStream } from "./workbench-meter.ts";

function ledger() {
  const events: string[] = [],
    receipts: (TokenUsage | null)[] = [];
  const calls: ModelCallPort = {
    reserve: async (r) => {
      assert.ok(r.inputTokens >= 1024);
      assert.ok(r.outputTokens <= 4096);
      events.push("reserve");
      return "call";
    },
    dispatch: async () => {
      events.push("dispatch");
    },
    settle: async (_id, usage) => {
      events.push("settle");
      receipts.push(usage);
    },
    cancel: async () => {
      events.push("cancel");
    },
  };
  return { events, receipts, calls };
}
test("model usage receipt precedes terminal tool call exposure", async () => {
  const l = ledger(),
    model = createMockPiModel(() => {
      l.events.push("provider");
      return { tool: "test", args: {} };
    });
  const stream = await meteredStream(model.stream, l.calls)(model.model, normalizeContext({ messages: [] }));
  for await (const e of stream)
    if (e.type === "done") {
      assert.equal(l.events.at(-1), "settle");
      l.events.push("done");
    }
  assert.deepEqual(l.events, ["reserve", "dispatch", "provider", "settle", "done"]);
  assert.ok(l.receipts[0] && l.receipts[0].output > 0); // Pi faux reports synthetic usage.
});
test("budget refusal and cancelled reservation do not invoke provider", async () => {
  const l = ledger(),
    model = createMockPiModel(() => {
      assert.fail("must not call provider");
    });
  await assert.rejects(
    async () =>
      meteredStream(model.stream, {
        ...l.calls,
        reserve: async () => {
          throw new Error("model_budget_exhausted");
        },
      })(model.model, normalizeContext({ messages: [] })),
    /model_budget_exhausted/,
  );
  const signal = AbortSignal.abort();
  await assert.rejects(async () =>
    meteredStream(model.stream, l.calls)(model.model, normalizeContext({ messages: [] }), { signal }),
  );
  assert.deepEqual(l.events, ["reserve", "cancel"]);
});
test("refused requests expose exact canonical UTF-8 estimates without context contents", async () => {
  const l = ledger();
  const model = createMockPiModel(() => assert.fail("provider must not be invoked"));
  const context = normalizeContext({
    messages: [{ role: "user", content: "Current workspace:\n秘密", timestamp: 0 }],
  });
  const expectedBytes = new TextEncoder().encode(JSON.stringify(context)).length;
  assert.ok(expectedBytes > JSON.stringify(context).length);
  await assert.rejects(
    async () =>
      meteredStream(model.stream, {
        ...l.calls,
        reserve: async (request, metrics) => {
          assert.ok(metrics);
          assert.equal(metrics.bytes, expectedBytes);
          assert.equal(request.inputTokens, Math.ceil(expectedBytes / 2.5) + 1024);
          assert.equal(metrics.workspaceMessages, 1);
          assert.ok(metrics.userBytes > 0);
          assert.ok(!JSON.stringify(metrics).includes("秘密"));
          throw new Error("model_budget_exhausted");
        },
      })(model.model, context),
    /model_budget_exhausted/,
  );
  assert.deepEqual(l.events, []);
});

test("timeout retains unknown usage and discards late executable content", async () => {
  const l = ledger(),
    model = createMockPiModel(() => ({ text: "unused" }));
  const source = createAssistantMessageEventStream();
  const stream = await meteredStream(() => source, l.calls, { firstEventMs: 20, idleMs: 20, totalMs: 60 })(
    model.model,
    normalizeContext({ messages: [] }),
  );
  const received = [];
  for await (const event of stream) received.push(event.type);
  const late = fauxAssistantMessage(fauxToolCall("send", {}), { stopReason: "toolUse" });
  source.push({ type: "done", reason: "toolUse", message: late });
  source.end();
  assert.deepEqual(l.receipts, [null]);
  assert.deepEqual(received, ["error"]);
});
test("missing terminal usage stays unknown; storage failure blocks tool execution", async () => {
  const model = createMockPiModel(() => ({ text: "unused" }));
  for (const failure of [false, true]) {
    const l = ledger(),
      message = fauxAssistantMessage(fauxToolCall("send", {}), { stopReason: "toolUse" });
    message.usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const source = createAssistantMessageEventStream();
    source.push({ type: "done", reason: "toolUse", message });
    source.end();
    if (failure)
      l.calls.settle = async () => {
        throw new Error("database_down");
      };
    const stream = await meteredStream(() => source, l.calls)(
      model.model,
      normalizeContext({ messages: [] }),
    );
    const types = [];
    for await (const event of stream) {
      types.push(event.type);
      if (event.type === "error") {
        assert.equal(event.error.errorMessage, "model_stream_receipt_failed");
        assert.deepEqual(event.error.content, []);
        assert.doesNotMatch(JSON.stringify(event), /database_down/);
      }
    }
    assert.deepEqual(types, [failure ? "error" : "done"]);
    if (!failure) assert.deepEqual(l.receipts, [null]);
  }
});

test("Pi canonical request preserves system updates and tools without charging repeated declarations", async () => {
  const tool = { name: "read", description: "read only", parameters: { type: "object" } };
  const context = normalizeContext({
    messages: [
      { role: "system", content: "Keep the page.", toolsAdded: [tool], timestamp: 0 },
      ...Array.from({ length: 10 }, (_, timestamp) => ({
        role: "system" as const,
        content: "",
        toolsAdded: [tool],
        timestamp,
      })),
      { role: "system", content: "Never resend.", sections: { mode: "verify" }, timestamp: 11 },
    ],
  });
  const before = JSON.stringify(context),
    l = ledger();
  let reserved = 0;
  const model = createMockPiModel((request) => {
    assert.equal(getCurrentSystemPrompt(request.messages), getCurrentSystemPrompt(context.messages));
    assert.deepEqual(getCurrentTools(request.messages), getCurrentTools(context.messages));
    assert.equal(request.messages.filter((m) => m.role === "system").length, 1);
    assert.equal(reserved, Math.ceil(new TextEncoder().encode(JSON.stringify(request)).length / 2.5) + 1024);
    return { text: "done" };
  });
  const stream = await meteredStream(model.stream, {
    ...l.calls,
    reserve: async (r, metrics) => {
      reserved = r.inputTokens;
      assert.ok(metrics);
      assert.equal(metrics.estimatedInputTokens, r.inputTokens);
      assert.equal(metrics.estimatedOutputTokens, r.outputTokens);
      assert.equal(Math.ceil(metrics.bytes / 2.5) + 1024, reserved);
      assert.equal(metrics.messages, 1);
      assert.equal(metrics.workspaceMessages, 0);
      assert.equal(metrics.userBytes + metrics.assistantBytes + metrics.toolResultBytes, 0);
      assert.ok(metrics.systemBytes > 0 && metrics.systemBytes < metrics.bytes);
      assert.ok(Object.values(metrics).every((value) => typeof value === "number"));
      return "call";
    },
  })(model.model, context);
  assert.equal((await stream.result()).stopReason, "stop");
  assert.equal(JSON.stringify(context), before);
});

test("inputReservation scales UTF-8 bytes conservatively by 1/2.5 and bounds image reservations", () => {
  const payload = normalizeContext({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "简历投递表单内容".repeat(2000) },
          { type: "image", data: "A".repeat(40_000), mimeType: "image/jpeg" },
        ],
        timestamp: 0,
      },
    ],
  });
  const stripped = {
    ...payload,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "简历投递表单内容".repeat(2000) },
          { type: "image", mimeType: "image/jpeg" },
        ],
        timestamp: 0,
      },
    ],
  };
  const utf8Bytes = new TextEncoder().encode(JSON.stringify(stripped)).length;
  const reserved = inputReservation(payload);
  assert.equal(reserved, Math.ceil(utf8Bytes / 2.5) + 1024 + 1500);
  assert.ok(
    reserved < utf8Bytes * 0.5,
    `expected realistic reservation well below 1 byte = 1 token (${reserved} vs ${utf8Bytes})`,
  );
});
