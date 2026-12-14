import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type Message, normalizeContext } from "@earendil-works/pi-ai";
import type { ContextPort, ContextSummary, PageState, SourceInfo } from "@pba/contracts/workbench";
import { contextBudget, contextTokens } from "./context-budget.ts";
import { ContextManager } from "./context-manager.ts";
import { lastBrowserAction, projectPage } from "./context-projection.ts";
import { parseSummary } from "./context-summary.ts";
import { createMockPiModel } from "./testing.ts";
import { runWorkbenchPi } from "./workbench.ts";
import { inputReservation } from "./workbench-meter.ts";

const source: SourceInfo = {
  id: randomUUID(),
  url: "https://example.com/a",
  title: "Article",
  hash: "a".repeat(64),
  covered: 100000,
  total: 100000,
};
function memory() {
  let saved: ContextSummary | null = null;
  const phases: string[] = [];
  const port: ContextPort = {
    load: async () => saved,
    save: async (next, version) => {
      assert.equal(version, saved?.version ?? 0);
      saved = structuredClone(next);
    },
    status: async (phase) => {
      phases.push(phase);
    },
    sources: async () => [source],
    read: async () => "saved text",
    search: async () => "[]",
    pause: async () => assert.fail("unexpected pause"),
  };
  return { port, phases, saved: () => saved };
}
function batch(i: number, size = 2000): Message[] {
  const call = fauxToolCall("browser_action", { action: { type: "read_page", offset: i * size } });
  return [
    fauxAssistantMessage(call, { stopReason: "toolUse" }),
    {
      role: "toolResult",
      toolCallId: call.id,
      toolName: "browser_action",
      content: [{ type: "text", text: `SOURCE ${source.id} ${"正文".repeat(size)} TAIL-${i}` }],
      isError: false,
      timestamp: i,
    },
  ];
}
const calls = {
  reserve: async () => randomUUID(),
  dispatch: async () => {},
  settle: async () => {},
  cancel: async () => {},
};
const summaryText = JSON.stringify({
  findings: [
    { text: "TypeScript support is documented; verify the source for exact APIs.", sourceIds: [source.id] },
  ],
  openQuestions: ["Compare remaining frameworks"],
  nextSteps: ["Read the remaining source"],
});

test("multiple durable compactions preserve newest chunks, tools and current corrections across restart", async () => {
  let summaries = 0;
  const model = createMockPiModel((context) => {
    summaries++;
    assert.ok(contextTokens(context) < contextBudget(16384, 2048).hard);
    return { text: summaryText };
  });
  model.model = { ...model.model, contextWindow: 16384, maxTokens: 2048 };
  const raw = Array.from({ length: 12 }, (_, i) => batch(i)).flat();
  const before = JSON.stringify(raw);
  const base = normalizeContext({
    systemPrompt: "Never submit forms.",
    tools: [{ name: "browser_action", description: "Browser", parameters: { type: "object" } }],
    messages: [],
  });
  const workspace: Message = {
    role: "user",
    content: "Current workspace: current correction: only TypeScript, never submit forms.",
    timestamp: 0,
  };
  const m = memory();
  const manager = new ContextManager(model, calls, m.port, new AbortController().signal);
  const first = await manager.prepare(base, raw, workspace, [source]);
  assert.ok(summaries >= 2);
  assert.ok(first.estimatedTokens <= first.inputLimit);
  assert.equal(JSON.stringify(raw), before);
  assert.match(JSON.stringify(first.context), /TAIL-11/);
  assert.match(JSON.stringify(first.context), /only TypeScript/);
  assert.match(JSON.stringify(first.context), /Never submit forms/);
  assert.match(JSON.stringify(first.context), /toolsAdded/);
  assert.ok(m.saved()?.through);
  const previousCalls = summaries;
  const restarted = new ContextManager(model, calls, m.port, new AbortController().signal);
  const restored = await restarted.prepare(base, JSON.parse(before) as Message[], workspace, [source]);
  assert.equal(summaries, previousCalls, "saved summary avoids paid replay on restart");
  assert.equal(restored.summaryVersion, first.summaryVersion);
  const extended = [...raw, ...Array.from({ length: 5 }, (_, i) => batch(12 + i)).flat()];
  const next = await restarted.prepare(
    base,
    extended,
    { ...workspace, content: "Current correction: include licensing and TypeScript." },
    [source],
  );
  assert.ok(next.summaryVersion > first.summaryVersion);
  assert.match(JSON.stringify(next.context), /include licensing/);
  assert.match(JSON.stringify(next.context), /TAIL-16/);
  assert.ok(m.phases.includes("compacting"));
});

test("invalid or cancelled summary never replaces durable memory", async () => {
  const m = memory();
  const model = createMockPiModel(() => ({ text: "not valid JSON" }));
  model.model = { ...model.model, contextWindow: 16384, maxTokens: 2048 };
  const manager = new ContextManager(model, calls, m.port, new AbortController().signal);
  await assert.rejects(
    manager.prepare(
      normalizeContext({ messages: [] }),
      Array.from({ length: 5 }, (_, i) => batch(i)).flat(),
      { role: "user", content: "Continue", timestamp: 0 },
      [source],
    ),
    /context_summary_invalid/,
  );
  assert.equal(m.saved(), null);
  assert.equal(m.phases.at(-1), "ready");
  const abort = new AbortController();
  const cancelled = createMockPiModel(() => {
    abort.abort();
    return { text: summaryText };
  });
  cancelled.model = { ...model.model };
  await assert.rejects(
    new ContextManager(cancelled, calls, m.port, abort.signal).prepare(
      normalizeContext({ messages: [] }),
      Array.from({ length: 5 }, (_, i) => batch(i)).flat(),
      { role: "user", content: "Continue", timestamp: 0 },
      [source],
    ),
  );
  assert.equal(m.saved(), null);
  assert.throws(() => parseSummary(summaryText, new Set()), /invalid_summary_source/);
});

test("actual Pi loop compacts comparison research without repeating tools or losing raw checkpoints", async () => {
  let reads = 0,
    summaries = 0;
  const checkpoints: Message[][] = [];
  const m = memory();
  const model = createMockPiModel((context) => {
    const sys = context.messages
      .filter((msg) => msg.role === "system")
      .map((msg) => msg.content)
      .join("\n");
    if (sys.includes("Compress historical browser research")) {
      summaries++;
      return { text: summaryText };
    }
    assert.match(JSON.stringify(context), /只比较 TypeScript/);
    if (reads < 12)
      return { tool: "browser_action", args: { action: { type: "read_page", offset: reads * 4000 } } };
    return { tool: "finish_task", args: { summary: "Compared TypeScript frameworks with references." } };
  });
  model.model = { ...model.model, contextWindow: 18000, maxTokens: 2048 };
  const result = await runWorkbenchPi(
    model,
    {
      calls,
      memory: m.port,
      observe: async () => ({
        id: "o",
        url: source.url,
        title: "Docs",
        text: "text".repeat(5000),
        elements: [],
      }),
      act: async () => ({
        state: "done",
        result: `Chunk ${reads++}: ${"资料".repeat(2000)}`,
        actionId: randomUUID(),
        isError: false,
      }),
      checkpoint: async (messages) => {
        checkpoints.push(structuredClone(messages) as Message[]);
      },
      handoff: async () => assert.fail("must not hand over browser"),
      requestInput: async () => assert.fail("unexpected question"),
      plan: async () => {
        throw new Error("unexpected plan");
      },
    },
    "对比框架",
    [],
    new AbortController().signal,
    { instructions: ["只比较 TypeScript，不提交表单"], actions: [] },
  );
  assert.match(result, /Compared/);
  assert.equal(reads, 12);
  assert.ok(summaries > 0);
  const last = checkpoints.at(-1) ?? [];
  assert.equal(
    last.filter((msg) => msg.role === "toolResult" && msg.toolName === "browser_action").length,
    12,
  );
  assert.equal(
    new Set(last.filter((msg) => msg.role === "toolResult").map((msg) => msg.toolCallId)).size,
    13,
  );
});

test("reading projection follows actions and can restore interactive controls", () => {
  const raw = batch(0, 1);
  const page = {
    id: "o",
    url: source.url,
    title: "Docs",
    text: "body".repeat(5000),
    elements: Array.from({ length: 100 }, (_, i) => ({
      name: `link ${i}`,
      role: "link",
      value: null,
      target: { observationId: "o", documentId: "d", frameId: "f", elementId: `${i}` },
    })),
  };
  assert.equal(projectPage(page, lastBrowserAction(raw)).elements.length, 0);
  assert.equal(projectPage(page, lastBrowserAction(raw)).text.length, 0);
  assert.equal(projectPage(page, undefined).elements.length, 24);
  assert.equal(page.elements.length, 100);
});

test("form projection retains combobox choices ahead of unrelated buttons", () => {
  const page: PageState = {
    id: "o",
    url: source.url,
    title: "Application",
    text: "Application form",
    formPlan: { url: source.url, fields: [{ field: "country", value: "United States" }] },
    elements: Array.from({ length: 110 }, (_, i) => ({
      name: `button ${i}`,
      role: "button",
      value: null,
      target: { observationId: "o", documentId: "d", frameId: "f", elementId: `${i}` },
    })),
  };
  page.elements.push({
    name: "Country",
    role: "combobox",
    value: null,
    target: { observationId: "o", documentId: "d", frameId: "f", elementId: "country" },
    control: {
      key: "country",
      kind: "combobox",
      required: true,
      options: ["United States"],
      actions: ["fill", "select_option"],
    },
  });
  const before = JSON.stringify(page);
  const projected = projectPage(page, "fill");
  assert.equal(projected.elements.length, 24);
  assert.equal(projected.elements[0]?.control?.key, "country");
  assert.deepEqual(projected.elements[0]?.control?.options, ["United States"]);
  assert.deepEqual(projected.formPlan, page.formPlan);
  assert.equal(JSON.stringify(page), before);
});

test("summary transport failure uses model recovery and resumes from raw checkpoints", async () => {
  let reads = 0,
    summaries = 0,
    failures = 0;
  let checkpoint: unknown[] = [];
  const m = memory();
  const model = createMockPiModel((context) => {
    if (
      context.messages.some(
        (msg) =>
          msg.role === "system" &&
          typeof msg.content === "string" &&
          msg.content.includes("Compress historical browser research"),
      )
    )
      return ++summaries === 1 ? { error: "model_timeout:first_event" } : { text: summaryText };
    return reads < 8
      ? { tool: "browser_action", args: { action: { type: "read_page", offset: reads * 4000 } } }
      : { tool: "finish_task", args: { summary: "Verified research." } };
  });
  model.model = { ...model.model, contextWindow: 18000, maxTokens: 2048 };
  const port: Parameters<typeof runWorkbenchPi>[1] = {
    calls,
    memory: m.port,
    observe: async () => ({ id: "o", url: source.url, title: "Docs", text: "body", elements: [] }),
    act: async () => ({
      state: "done",
      result: `Chunk ${reads++}: ${"资料".repeat(2000)}`,
      actionId: randomUUID(),
      isError: false,
    }),
    checkpoint: async (messages) => {
      checkpoint = structuredClone(messages);
    },
    modelFailure: async (failure) => {
      assert.equal(failure.code, "model_timeout:first_event");
      failures++;
    },
    handoff: async () => assert.fail("no human takeover"),
    requestInput: async () => assert.fail("no clarification"),
    plan: async () => assert.fail("no chat plan"),
  };
  await assert.rejects(
    runWorkbenchPi(model, port, "对比框架", [], new AbortController().signal, {
      instructions: [],
      actions: [],
    }),
    /model_timeout:first_event/,
  );
  assert.equal(failures, 1);
  assert.equal(m.saved(), null);
  assert.ok(checkpoint.length > 0);
  const answer = await runWorkbenchPi(
    model,
    port,
    "对比框架",
    [],
    new AbortController().signal,
    { instructions: [], actions: [] },
    undefined,
    checkpoint,
  );
  assert.match(answer, /Verified/);
  assert.equal(reads, 8);
  assert.ok(m.saved());
});

test("budget pressure compacts below the window threshold and retries one malformed summary", async () => {
  let attempts = 0;
  const model = createMockPiModel(() => ({ text: ++attempts === 1 ? "{" : summaryText }));
  model.model = { ...model.model, contextWindow: 100000, maxTokens: 4096 };
  const m = memory();
  const raw = Array.from({ length: 5 }, (_, i) => batch(i)).flat();
  const before = JSON.stringify(raw);
  const manager = new ContextManager(
    model,
    calls,
    m.port,
    new AbortController().signal,
    async () => 10,
    async () => 30000,
  );
  const result = await manager.prepare(
    normalizeContext({ messages: [] }),
    raw,
    { role: "user", content: "Current correction: compare TypeScript only.", timestamp: 0 },
    [source],
  );
  assert.ok(attempts >= 2);
  assert.ok(result.summaryVersion > 0);
  assert.ok(inputReservation(result.context) <= 30000);
  assert.match(JSON.stringify(result.context), /TAIL-4/);
  assert.equal(JSON.stringify(raw), before);
});

test("low monetary headroom reserves a verified closeout before request-count exhaustion", async () => {
  let requests = 0;
  const model = createMockPiModel((context) => {
    requests++;
    assert.match(JSON.stringify(context), /reserved for honest closeout/);
    return { tool: "finish_task", args: { summary: "Verified result from saved evidence." } };
  });
  const result = await runWorkbenchPi(
    model,
    {
      calls,
      memory: memory().port,
      remainingRequests: async () => 10,
      inputAllowance: async () => 20000,
      observe: async () => ({
        id: "o",
        url: source.url,
        title: "Docs",
        text: "Verified content",
        elements: [],
      }),
      act: async () => assert.fail("no additional browser actions during closeout"),
      checkpoint: async () => {},
      handoff: async () => assert.fail("no browser handoff"),
      requestInput: async () => assert.fail("unexpected input request"),
      plan: async () => assert.fail("unexpected chat plan"),
    },
    "Summarize the observed page",
    [],
    new AbortController().signal,
    { instructions: [], actions: [] },
  );
  assert.equal(requests, 1);
  assert.match(result, /Verified result/);
});

test("an unaffordable first summary group is budget pressure, not a context overflow", async () => {
  const model = createMockPiModel(() => assert.fail("must not call provider"));
  const manager = new ContextManager(
    model,
    calls,
    memory().port,
    new AbortController().signal,
    async () => 10,
    async () => 0,
  );
  await assert.rejects(
    manager.prepare(
      normalizeContext({ messages: [] }),
      [...batch(0, 2), ...batch(1, 2)],
      { role: "user", content: "Continue", timestamp: 0 },
      [source],
    ),
    /context_summary_budget_insufficient/,
  );
});
