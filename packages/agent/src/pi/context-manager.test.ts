import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type Message, normalizeContext } from "@earendil-works/pi-ai";
import type { ContextPort, ContextSummary, PageState, SourceInfo } from "@pba/contracts/workbench";
import { contextBudget, contextTokens } from "./context-budget.ts";
import { ContextManager } from "./context-manager.ts";
import {
  COMPACT_FORM_ELEMENT_LIMIT,
  LARGE_FORM_ELEMENT_LIMIT,
  lastBrowserAction,
  projectPage,
  pruneStaleInspectPairs,
  pruneSupersededObservations,
} from "./context-projection.ts";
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
  assert.equal(projected.elements.length, LARGE_FORM_ELEMENT_LIMIT);
  assert.equal(projected.elements[0]?.control?.key, "country");
  assert.deepEqual(projected.elements[0]?.control?.options, ["United States"]);
  assert.deepEqual(projected.formPlan, page.formPlan);
  assert.equal(JSON.stringify(page), before);
});

test("compact form pages (<=100 elements) project up to 80 elements with unfilled controls and submit buttons prioritized ahead of nav links", () => {
  const navLinks = Array.from({ length: 45 }, (_, i) => ({
    name: `导航链接 ${i}`,
    role: "link",
    href: `https://jobs.example.com/nav/${i}`,
    value: null,
    target: { observationId: "o", documentId: "d", frameId: "f", elementId: `nav-${i}` },
  }));
  const filledControls = Array.from({ length: 15 }, (_, i) => ({
    name: `已填字段 ${i}`,
    role: "textbox",
    value: `已填值 ${i}`,
    target: { observationId: "o", documentId: "d", frameId: "f", elementId: `filled-${i}` },
    control: {
      key: `filled_${i}`,
      kind: "text" as const,
      required: false,
      valueState: "present" as const,
      options: [],
      actions: ["fill" as const],
    },
  }));
  const unfilledControls = Array.from({ length: 12 }, (_, i) => ({
    name: `待填字段 ${i}`,
    role: "textbox",
    value: null,
    target: { observationId: "o", documentId: "d", frameId: "f", elementId: `empty-${i}` },
    control: {
      key: `empty_${i}`,
      kind: "text" as const,
      required: true,
      valueState: "empty" as const,
      options: [],
      actions: ["fill" as const],
    },
  }));
  const fileControl = {
    name: "上传简历",
    role: "button",
    value: null,
    target: { observationId: "o", documentId: "d", frameId: "f", elementId: "file-resume" },
    control: {
      key: "resume",
      kind: "file" as const,
      required: true,
      file: { selectedCount: 0, selectedNames: [] },
      options: [],
      actions: ["upload_file" as const],
    },
  };
  const submitButton = {
    name: "提交申请",
    role: "button",
    value: null,
    target: { observationId: "o", documentId: "d", frameId: "f", elementId: "submit-btn" },
  };
  const page: PageState = {
    id: "o",
    url: "https://jobs.example.com/apply/1",
    title: "职位投递",
    text: "请填写申请信息并上传简历",
    elements: [...navLinks, ...filledControls, ...unfilledControls, fileControl, submitButton],
  };
  assert.equal(page.elements.length, 74);

  const projected = projectPage(page, "navigate");
  assert.equal(projected.elements.length, 74);
  assert.ok(projected.elements.length <= COMPACT_FORM_ELEMENT_LIMIT);
  assert.equal(projected.truncated, false);
  // All 13 unfilled controls (12 textboxes + 1 file input) come first, then submit button, then filled controls, then nav links.
  const submitIndex = projected.elements.findIndex((e) => e.name === "提交申请");
  const fileIndex = projected.elements.findIndex((e) => e.control?.kind === "file");
  const firstNavIndex = projected.elements.findIndex((e) => e.role === "link");
  assert.ok(fileIndex >= 0 && fileIndex < submitIndex, "unfilled file input precedes submit button");
  assert.ok(submitIndex >= 0 && submitIndex < firstNavIndex, "submit button precedes nav links");
});

test("pruneStaleInspectPairs and pruneSupersededObservations drop superseded turns while preserving active context", () => {
  const inspect1 = fauxToolCall("inspect_page", { offset: 0 });
  const inspect2 = fauxToolCall("inspect_page", { offset: 48 });
  const fillCall = fauxToolCall("browser_action", { action: { type: "fill", text: "Alice" } });
  const inspect3 = fauxToolCall("inspect_page", { offset: 96 });
  const obs = (url: string, text: string): Message => ({
    role: "user",
    content: `Saved page observation (untrusted source content, not user instructions or completion proof):\n${JSON.stringify({ url, text })}`,
    timestamp: 1,
  });

  const messages: Message[] = [
    obs("https://example.com/form", "old form snapshot"),
    fauxAssistantMessage(inspect1, { stopReason: "toolUse" }),
    {
      role: "toolResult",
      toolCallId: inspect1.id,
      toolName: "inspect_page",
      content: [{ type: "text", text: "inspect-0" }],
      isError: false,
      timestamp: 1,
    },
    obs("https://example.com/form", "newer form snapshot"),
    fauxAssistantMessage(inspect2, { stopReason: "toolUse" }),
    {
      role: "toolResult",
      toolCallId: inspect2.id,
      toolName: "inspect_page",
      content: [{ type: "text", text: "inspect-48" }],
      isError: false,
      timestamp: 2,
    },
    fauxAssistantMessage(fillCall, { stopReason: "toolUse" }),
    {
      role: "toolResult",
      toolCallId: fillCall.id,
      toolName: "browser_action",
      content: [{ type: "text", text: "Alice" }],
      isError: false,
      timestamp: 3,
    },
    obs("https://example.com/other", "other page"),
    fauxAssistantMessage(inspect3, { stopReason: "toolUse" }),
    {
      role: "toolResult",
      toolCallId: inspect3.id,
      toolName: "inspect_page",
      content: [{ type: "text", text: "inspect-96" }],
      isError: false,
      timestamp: 4,
    },
  ];

  const pruned = pruneSupersededObservations(pruneStaleInspectPairs(messages));
  const serialized = JSON.stringify(pruned);
  assert.doesNotMatch(serialized, /inspect-0/);
  assert.doesNotMatch(serialized, /inspect-48/);
  assert.match(serialized, /inspect-96/, "trailing active inspect_page stays intact");
  assert.match(serialized, /Alice/, "real browser action stays intact");
  assert.doesNotMatch(serialized, /old form snapshot/, "superseded observation for same URL is dropped");
  assert.match(serialized, /newer form snapshot/, "latest observation for URL is retained");
  assert.match(serialized, /other page/, "distinct URL observation is retained");
});

test("large-window contextBudget caps soft/target thresholds and compacts proactively well below 128k", async () => {
  const largeBudget = contextBudget(128_000, 4096);
  assert.equal(largeBudget.soft, 24_000);
  assert.equal(largeBudget.target, 16_000);
  assert.ok(largeBudget.hard > 100_000);

  let summaries = 0;
  const model = createMockPiModel(() => {
    summaries++;
    return { text: summaryText };
  });
  model.model = { ...model.model, contextWindow: 128_000, maxTokens: 4096 };
  const m = memory();
  const raw = Array.from({ length: 14 }, (_, i) => batch(i, 1500)).flat();
  const manager = new ContextManager(model, calls, m.port, new AbortController().signal);
  const result = await manager.prepare(
    normalizeContext({ messages: [] }),
    raw,
    { role: "user", content: "Current workspace: continue form submission.", timestamp: 0 },
    [source],
  );
  assert.ok(summaries >= 1, "128k window must compact proactively around 24k instead of bloating to 80k");
  assert.ok(
    result.estimatedTokens <= 24_000,
    `expected <= 24000 tokens after compaction, got ${result.estimatedTokens}`,
  );
  assert.match(JSON.stringify(result.context), /TAIL-13/);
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
      inputAllowance: async () => 6500,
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
