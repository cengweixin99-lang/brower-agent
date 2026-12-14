import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  normalizeContext,
} from "@earendil-works/pi-ai";
import type { StreamDiagnostic } from "./diagnostics.ts";
import { createMockPiModel } from "./testing.ts";
import { boundedStream } from "./workbench-stream.ts";

const model = createMockPiModel(() => ({ text: "mock" })).model;
const context = normalizeContext({ messages: [] });

test("an already cancelled execution never starts a provider request", async () => {
  const abort = new AbortController();
  abort.abort();
  let calls = 0;
  const output = await boundedStream(() => {
    calls++;
    return createAssistantMessageEventStream();
  })(model, context, { signal: abort.signal });
  assert.equal((await output.result()).stopReason, "aborted");
  assert.equal(calls, 0);
});

test("explicit cancellation aborts upstream and rejects late tool completion", async () => {
  const input = createAssistantMessageEventStream();
  const abort = new AbortController();
  let upstream: AbortSignal | undefined;
  const output = await boundedStream((_model, _context, options) => {
    upstream = options?.signal;
    return input;
  })(model, context, { signal: abort.signal });
  abort.abort();
  assert.equal(upstream?.aborted, true);
  assert.equal((await output.result()).errorMessage, "model_cancelled");
  input.push({
    type: "done",
    reason: "toolUse",
    message: fauxAssistantMessage(fauxToolCall("browser_action", { type: "chat_send" })),
  });
  input.end();
  const types: string[] = [];
  for await (const event of output) types.push(event.type);
  assert.deepEqual(types, ["error"]);
});
test("missing first event cancels upstream and discards a late Send tool call", async () => {
  const input = createAssistantMessageEventStream();
  let cancelled = false;
  const output = await boundedStream(
    (_model, _context, options) => {
      options?.signal?.addEventListener("abort", () => {
        cancelled = true;
      });
      return input;
    },
    { firstEventMs: 30, idleMs: 100, totalMs: 300 },
  )(model, context);
  assert.equal((await output.result()).errorMessage, "model_timeout:first_event");
  assert.equal(cancelled, true);
  input.push({
    type: "done",
    reason: "toolUse",
    message: fauxAssistantMessage(fauxToolCall("browser_action", { type: "chat_send" })),
  });
  input.end();
  const events = [];
  for await (const event of output) events.push(event.type);
  assert.deepEqual(events, ["error"]);
});

test("idle stream and continuously active stream have distinct deadlines", async () => {
  for (const active of [false, true]) {
    const input = createAssistantMessageEventStream();
    const partial = fauxAssistantMessage("text");
    const output = await boundedStream(() => input, { firstEventMs: 100, idleMs: 50, totalMs: 160 })(
      model,
      context,
    );
    input.push({ type: "start", partial });
    const timer = active
      ? setInterval(() => input.push({ type: "text_delta", contentIndex: 0, delta: "x", partial }), 10)
      : undefined;
    try {
      assert.equal(
        (await output.result()).errorMessage,
        active ? "model_timeout:total" : "model_timeout:idle",
      );
    } finally {
      clearInterval(timer);
      input.end(partial);
    }
  }
});

test("healthy slow stream stays live and finishes, explicit cancellation exits promptly", async () => {
  const input = createAssistantMessageEventStream();
  const message = fauxAssistantMessage("complete");
  const output = await boundedStream(() => input, { firstEventMs: 200, idleMs: 100, totalMs: 1000 })(
    model,
    context,
  );
  input.push({ type: "start", partial: message });
  for (let i = 0; i < 4; i++) {
    await delay(30);
    input.push({ type: "text_delta", contentIndex: 0, delta: "x", partial: message });
  }
  input.push({ type: "done", reason: "stop", message });
  input.end();
  assert.equal((await output.result()).stopReason, "stop");
  const abort = new AbortController();
  const waiting = createAssistantMessageEventStream();
  const stopped = await boundedStream(() => waiting)(model, context, { signal: abort.signal });
  abort.abort();
  assert.equal((await stopped.result()).stopReason, "aborted");
  waiting.end(message);
});

test("provider timing distinguishes first event and first output; broken diagnostics are inert", async () => {
  const input = createAssistantMessageEventStream();
  const events: StreamDiagnostic[] = [];
  const message = fauxAssistantMessage("SECRET");
  const output = await boundedStream(
    () => input,
    { firstEventMs: 200, idleMs: 200, totalMs: 1000 },
    (event) => {
      events.push(event);
      throw new Error("diagnostic sink failure");
    },
  )(model, context);
  input.push({ type: "start", partial: message });
  await delay(10);
  input.push({ type: "text_delta", contentIndex: 0, delta: "SECRET", partial: message });
  input.push({ type: "text_delta", contentIndex: 0, delta: "SECRET", partial: message });
  input.push({ type: "done", reason: "stop", message });
  input.end();
  assert.equal((await output.result()).stopReason, "stop");
  assert.deepEqual(
    events.map((e) => e.phase),
    ["started", "first_event", "first_output", "completed"],
  );
  assert.ok((events[2]?.elapsedMs ?? 0) >= (events[1]?.elapsedMs ?? 0));
  assert.ok(!JSON.stringify(events).includes("SECRET"));
});

test("provider diagnostic timeout has one terminal and excludes late output", async () => {
  const input = createAssistantMessageEventStream();
  const events: StreamDiagnostic[] = [];
  const output = await boundedStream(
    () => input,
    { firstEventMs: 15, idleMs: 50, totalMs: 200 },
    (event) => events.push(event),
  )(model, context);
  await output.result();
  input.push({ type: "done", reason: "stop", message: fauxAssistantMessage("late SECRET") });
  input.end();
  await delay(5);
  assert.deepEqual(
    events.map((e) => e.phase),
    ["started", "failed"],
  );
  assert.equal(events[1]?.code, "model_timeout:first_event");
});

test("untrusted error events are sanitized, cancellation and incomplete streams stay distinct", async () => {
  for (const kind of ["provider", "aborted", "incomplete", "throw"] as const) {
    const input = createAssistantMessageEventStream();
    const events: StreamDiagnostic[] = [];
    const output = await boundedStream(
      () => {
        if (kind === "throw") throw new Error("SECRET http 401");
        return input;
      },
      undefined,
      (event) => events.push(event),
    )(model, context);
    if (kind === "provider" || kind === "aborted") {
      const error = fauxAssistantMessage(fauxToolCall("browser_action", { secret: "SECRET" }), {
        stopReason: kind === "aborted" ? "aborted" : "error",
        errorMessage: "model_stream_SECRET http 401 insufficient_quota",
      });
      input.push({ type: "error", reason: kind === "aborted" ? "aborted" : "error", error });
    }
    input.end();
    const message = await output.result();
    assert.equal(
      message.errorMessage,
      kind === "provider"
        ? "model_stream_provider_error:unknown"
        : kind === "aborted"
          ? "model_cancelled"
          : kind === "incomplete"
            ? "model_stream_incomplete"
            : "model_stream_error",
    );
    assert.deepEqual(message.content, []);
    assert.equal(message.usage.totalTokens, 0);
    assert.equal(events.filter((event) => ["failed", "cancelled"].includes(event.phase)).length, 1);
    assert.equal(events.at(-1)?.phase, kind === "aborted" ? "cancelled" : "failed");
    assert.doesNotMatch(JSON.stringify({ message, events }), /SECRET|insufficient_quota/);
  }
});
