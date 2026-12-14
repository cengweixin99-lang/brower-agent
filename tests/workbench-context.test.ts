import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMockPiModel } from "../packages/agent/src/pi/testing.ts";
import { runWorkbenchPi, type WorkbenchPort } from "../packages/agent/src/pi/workbench.ts";
import type { ContextSummary, PriceSchedule } from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";

const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
test("durable compaction resumes after commit without replaying tools; scoped reads, costs and context pause survive", async () => {
  assert.ok(process.env.DATABASE_URL);
  const store = new WorkbenchStore(
    process.env.DATABASE_URL,
    `wb_context_${randomUUID().replaceAll("-", "")}`,
  );
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const apply = async () => {};
  let reads = 0,
    summaries = 0,
    crash = true;
  const goal = "对比 Agent 框架，找到适合 TS 的；不得提交表单";
  const model = createMockPiModel((context) => {
    if (
      context.messages.some(
        (m) =>
          m.role === "system" &&
          typeof m.content === "string" &&
          m.content.includes("Compress historical browser research"),
      )
    ) {
      summaries++;
      const input = context.messages.find((m) => m.role === "user");
      assert.ok(input?.role === "user" && typeof input.content === "string");
      const parsed = JSON.parse(input.content) as { sources: { id: string }[] };
      return {
        text: JSON.stringify({
          findings: [
            {
              text: "TypeScript supported; verify original sources.",
              sourceIds: parsed.sources.slice(0, 1).map((s) => s.id),
            },
          ],
          openQuestions: [],
          nextSteps: ["Continue comparison"],
        }),
      };
    }
    assert.match(JSON.stringify(context), /不得提交表单/);
    return reads < 12
      ? { tool: "browser_action", args: { action: { type: "read_page", offset: 0 } } }
      : { tool: "finish_task", args: { summary: "Comparison finished." } };
  });
  model.model = { ...model.model, contextWindow: 18000, maxTokens: 2048 };
  const pricing: PriceSchedule = {
    provider: model.model.provider,
    model: model.model.id,
    version: "fixture",
    currency: "TEST",
    rates: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  };
  try {
    const profile = await runtime.createProfile(meta(), "context");
    const conv = await runtime.createConversation(meta(), profile, "context");
    const id = await runtime.message(conv, meta((await runtime.view(conv)).conversation.version), goal);
    const e = await runtime.start(id);
    assert.ok(e);
    await runtime.billing.configure(id, e.run.epoch, "TEST", 1000000);
    const port = (epoch: number): WorkbenchPort => ({
      calls: {
        reserve: (request) =>
          runtime.billing.reserve(randomUUID(), id, epoch, request, pricing, 1000000, 100),
        dispatch: (call) => runtime.billing.dispatch(call, id, epoch),
        settle: (call, usage, reason) => runtime.billing.settle(call, id, usage, reason),
        cancel: (call) => runtime.billing.cancel(call, id),
      },
      memory: {
        load: () => runtime.memory.load(id),
        save: async (summary, version) => {
          await runtime.memory.save(id, epoch, summary, version);
          if (crash) {
            crash = false;
            throw new Error("crash_after_summary_commit");
          }
        },
        status: (phase) => runtime.memory.status(id, epoch, phase),
        sources: () => runtime.memory.sources(id),
        read: (source, offset, limit) => runtime.memory.read(id, source, offset, limit),
        search: (query) => runtime.memory.search(id, query),
        pause: (message) => runtime.pauseContext(id, epoch, message),
      },
      observe: async () => ({
        id: "o",
        url: "https://example.com/docs",
        title: "Docs",
        text: "Documentation",
        elements: [],
      }),
      act: async (callId, request) => {
        const action = await runtime.prepareAction(id, epoch, callId, request);
        const text = `Source ${reads++}: ${"正文".repeat(2000)}`;
        const result = JSON.stringify({
          kind: "article_chunk",
          url: `https://example.com/${reads}`,
          title: `Article ${reads}`,
          hash: "a".repeat(64),
          offset: 0,
          end: text.length,
          total: text.length,
          text,
          nextOffset: null,
        });
        await runtime.settle(action.id, "succeeded", result);
        return { state: "done", result, actionId: action.id, isError: false };
      },
      checkpoint: (messages) => runtime.checkpoint(id, epoch, messages),
      handoff: async () => assert.fail("unexpected human takeover"),
      requestInput: async () => assert.fail("unexpected input"),
      plan: async () => {
        throw new Error("unexpected plan");
      },
    });
    await assert.rejects(
      runWorkbenchPi(
        model,
        port(e.run.epoch),
        goal,
        [],
        new AbortController().signal,
        await runtime.context(id),
      ),
      /crash_after_summary_commit/,
    );
    const saved = await runtime.memory.load(id);
    assert.ok(saved);
    const before = (await runtime.view(conv)).actions;
    const recovered = await runtime.recovery.retry(id, e.run.epoch, true, apply);
    assert.ok(recovered);
    const result = await runWorkbenchPi(
      model,
      port(recovered.run.epoch),
      goal,
      [],
      new AbortController().signal,
      await runtime.context(id),
      undefined,
      await runtime.recovery.checkpoint(id),
    );
    assert.equal(result, "Comparison finished.");
    const after = await runtime.view(conv);
    assert.equal(after.actions.length, 12);
    assert.equal(reads, 12);
    assert.equal(new Set(after.actions.map((a) => a.toolCallId)).size, 12);
    assert.deepEqual(after.actions.slice(0, before.length), before);
    assert.ok(((await runtime.memory.load(id))?.version ?? 0) > saved.version);
    assert.equal(after.costs[0]?.requests, 13 + summaries);
    assert.equal(after.costs[0]?.unknownRequests, 0);
    const sources = await runtime.memory.sources(id);
    const first = sources[0];
    assert.ok(first);
    assert.match(await runtime.memory.read(id, first.id, 0, 100), /Source 0/);
    assert.match(await runtime.memory.search(id, "Source 0"), new RegExp(first.id));
    await assert.rejects(runtime.memory.read(id, first.id, first.total, 100), /source_range_not_read/);
    const foreignConv = await runtime.createConversation(meta(), profile, "other");
    const foreignRun = await runtime.message(
      foreignConv,
      meta((await runtime.view(foreignConv)).conversation.version),
      "other",
    );
    await assert.rejects(runtime.memory.read(foreignRun, first.id, 0, 100), /context_source_out_of_scope/);
    const current = await runtime.memory.load(id);
    assert.ok(current);
    const next: ContextSummary = { ...current, version: current.version + 1 };
    await runtime.message(conv, meta(after.conversation.version), "追加：也比较许可证");
    await assert.rejects(
      runtime.memory.save(id, recovered.run.epoch, next, current.version),
      /execution_revoked/,
    );
    await runtime.reconcileControls(apply);
    const resumed = await runtime.start(id);
    assert.ok(resumed);
    assert.ok((await runtime.context(id)).instructions.includes("追加：也比较许可证"));
    await runtime.pauseContext(id, resumed.run.epoch, "上下文整理暂停，无需操作浏览器。");
    const modes: string[] = [];
    await runtime.reconcileControls(async (_e, mode) => {
      modes.push(mode);
    });
    const paused = await runtime.view(conv);
    assert.equal(paused.runs[0]?.reason, "context");
    assert.equal(paused.runs[0]?.restoreCheckpoint, true);
    assert.equal(paused.lease.state, "idle");
    assert.ok(paused.allowedCommands.includes("resume"));
    assert.ok(!modes.includes("human"));
    assert.equal((await runtime.memory.load(id))?.version, current.version);
  } finally {
    await store.pool.query(`DROP SCHEMA ${store.schema} CASCADE`);
    await store.close();
  }
});
