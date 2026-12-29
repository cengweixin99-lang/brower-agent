import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createMockPiModel } from "../packages/agent/src/pi/testing.ts";
import { runWorkbenchPi, type WorkbenchPort } from "../packages/agent/src/pi/workbench.ts";
import type { PageState } from "../packages/contracts/src/workbench/index.ts";
import { SqliteWorkbenchStore } from "../packages/persistence/src/workbench/sqlite-store.ts";
import { Runtime } from "../packages/runtime/src/index.ts";

const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });

function makePage(url: string, title: string, text: string): PageState {
  return {
    id: randomUUID(),
    url,
    title,
    text,
    elements: [],
  };
}

function makePort(
  runtime: Runtime,
  runId: string,
  epoch: number,
  conversationId: string,
  pageRef: { current: PageState },
  counters: { observes: number; handoffs: number; inputs: number },
): WorkbenchPort {
  return {
    sessionKey: conversationId,
    calls: {
      reserve: async () => randomUUID(),
      dispatch: async () => {},
      settle: async () => {},
      cancel: async () => {},
    },
    observe: async () => {
      counters.observes++;
      return pageRef.current;
    },
    act: async () => {
      throw new Error("unexpected_browser_action");
    },
    plan: async () => {
      throw new Error("unexpected_plan");
    },
    checkpoint: async (messages) => {
      await runtime.checkpoint(runId, epoch, messages);
    },
    requestInput: async (prompt, options) => {
      counters.inputs++;
      await runtime.requestInput(runId, epoch, prompt, options);
    },
    handoff: async (prompt) => {
      counters.handoffs++;
      await runtime.requestHandoff(runId, epoch, prompt);
    },
  };
}

test("request_handoff -> sessionLost -> connected -> resume observes live page instead of looping handoff", async () => {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);

  try {
    const profileId = await runtime.createProfile(meta(), "默认身份");
    const convId = await runtime.createConversation(meta(), profileId, "登录后继续");
    const version = async () => (await runtime.view(convId)).conversation.version;
    const runId = await runtime.message(convId, meta(await version()), "检查订单状态");

    const started1 = await runtime.start(runId);
    assert.ok(started1);
    const pageRef = { current: makePage("https://shop.example.com/login", "请登录", "扫码登录") };
    const counters = { observes: 0, handoffs: 0, inputs: 0 };

    const loginModel = createMockPiModel(() => ({
      tool: "request_handoff",
      args: { prompt: "请先完成登录，完成后点击继续。" },
    }));

    await assert.rejects(
      runWorkbenchPi(
        loginModel,
        makePort(runtime, runId, started1.run.epoch, convId, pageRef, counters),
        "检查订单状态",
        [],
        new AbortController().signal,
        await runtime.context(runId),
      ),
      /handoff_suspended/,
    );
    assert.equal(counters.handoffs, 1);

    // requestHandoff immediately paired the checkpoint and cleared restoreCheckpoint
    const afterHandoffExec = await runtime.getExecution(runId);
    assert.equal(afterHandoffExec.run.restoreCheckpoint, false);
    const pairedAfterHandoff = await runtime.recovery.checkpoint(runId);
    const tail = pairedAfterHandoff.at(-1) as Record<string, unknown> | undefined;
    assert.equal(tail?.role, "toolResult");
    assert.equal(tail?.toolName, "request_handoff");

    await runtime.reconcileControls(async () => {});
    assert.equal((await runtime.getExecution(runId)).run.status, "suspended");
    assert.equal((await runtime.getExecution(runId)).run.reason, "handoff");

    // Simulate desktop restart / browser disconnect setting restoreCheckpoint = true
    const disc = await runtime.recovery.disconnect(started1.session.id);
    assert.equal((await runtime.getExecution(runId)).run.restoreCheckpoint, true);
    await runtime.recovery.connected(
      started1.session.id,
      disc.lease.epoch,
      "inst-2",
      "https://shop.example.com/orders",
      "我的订单",
    );
    assert.equal((await runtime.getExecution(runId)).run.status, "suspended");
    assert.equal((await runtime.getExecution(runId)).run.reason, "paused");

    // User already logged in and clicks Resume
    await runtime.control(runId, meta(await version()), "resume");
    await runtime.reconcileControls(async () => {});
    const started2 = await runtime.start(runId);
    assert.ok(started2);

    pageRef.current = makePage("https://shop.example.com/orders", "我的订单", "已登录：订单 #10086 已发货");
    const resumedCounters = { observes: 0, handoffs: 0, inputs: 0 };
    let resumedModelCalls = 0;
    const resumedModel = createMockPiModel((ctx) => {
      resumedModelCalls++;
      assert.match(JSON.stringify(ctx.messages), /10086/);
      return { tool: "finish_task", args: { summary: "已确认登录，订单 #10086 已发货。" } };
    });

    const restored = await runtime.recovery.checkpoint(runId);
    const summary = await runWorkbenchPi(
      resumedModel,
      makePort(runtime, runId, started2.run.epoch, convId, pageRef, resumedCounters),
      "检查订单状态",
      [],
      new AbortController().signal,
      await runtime.context(runId),
      undefined,
      restored,
    );

    assert.equal(resumedCounters.handoffs, 0, "must never replay old request_handoff after resume");
    assert.ok(resumedCounters.observes >= 1, "must observe the live logged-in page on resume");
    assert.equal(resumedModelCalls, 1, "must invoke the model on resume");
    assert.equal(summary, "已确认登录，订单 #10086 已发货。");
  } finally {
    await store.close();
  }
});

test("resume heals pre-existing stuck run with unpaired request_handoff checkpoint and restoreCheckpoint=true", async () => {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);

  try {
    const profileId = await runtime.createProfile(meta(), "默认身份");
    const convId = await runtime.createConversation(meta(), profileId, "历史卡死会话");
    const version = async () => (await runtime.view(convId)).conversation.version;
    const runId = await runtime.message(convId, meta(await version()), "继续任务");

    const started = await runtime.start(runId);
    assert.ok(started);

    // Seed exact pre-fix DB state: checkpoint ends with unpaired request_handoff,
    // run is suspended (paused) with restoreCheckpoint = true, lease is idle.
    await runtime.checkpoint(runId, started.run.epoch, [
      { role: "user", content: "继续任务", timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "legacy-handoff-call",
            name: "request_handoff",
            arguments: { prompt: "请登录" },
          },
        ],
        api: "openai-responses",
        provider: "openai-compatible",
        model: "mock",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 2,
      },
    ]);
    await runtime.tx(async (tx) => {
      const e = await runtime.execution(tx, runId);
      e.run.status = "suspended";
      e.run.reason = "paused";
      e.run.restoreCheckpoint = true;
      e.lease.state = "idle";
      e.lease.runId = null;
      await tx.put("runs", e.run);
      await tx.put("leases", e.lease);
    });

    // Clicking Resume heals the unpaired checkpoint so worker does not replay request_handoff.
    await runtime.control(runId, meta(await version()), "resume");
    await runtime.reconcileControls(async () => {});
    const resumedExec = await runtime.start(runId);
    assert.ok(resumedExec);

    const restored = await runtime.recovery.checkpoint(runId);
    const tail = restored.at(-1) as Record<string, unknown> | undefined;
    assert.equal(tail?.role, "toolResult");
    assert.equal(tail?.toolCallId, "legacy-handoff-call");
    assert.equal(tail?.toolName, "request_handoff");

    const pageRef = { current: makePage("https://shop.example.com/home", "首页", "欢迎回来，已登录") };
    const counters = { observes: 0, handoffs: 0, inputs: 0 };
    let modelCalls = 0;
    const model = createMockPiModel(() => {
      modelCalls++;
      return { tool: "finish_task", args: { summary: "历史卡死会话已恢复并完成。" } };
    });

    const summary = await runWorkbenchPi(
      model,
      makePort(runtime, runId, resumedExec.run.epoch, convId, pageRef, counters),
      "继续任务",
      [],
      new AbortController().signal,
      await runtime.context(runId),
      undefined,
      restored,
    );

    assert.equal(counters.handoffs, 0);
    assert.ok(counters.observes >= 1);
    assert.equal(modelCalls, 1);
    assert.equal(summary, "历史卡死会话已恢复并完成。");
  } finally {
    await store.close();
  }
});

test("requestInput pairs its checkpoint and clears restoreCheckpoint, while uncommitted mid-tool crash still replays handoff", async () => {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);

  try {
    const profileId = await runtime.createProfile(meta(), "默认身份");
    const convId = await runtime.createConversation(meta(), profileId, "澄清与崩溃恢复");
    const version = async () => (await runtime.view(convId)).conversation.version;
    const runId = await runtime.message(convId, meta(await version()), "填写表单");

    const started = await runtime.start(runId);
    assert.ok(started);

    // 1. Mid-tool crash BEFORE runtime.requestHandoff commits: checkpoint has unpaired
    //    request_handoff and run is still running -> replay invokes port.handoff once.
    const crashCheckpoint = [
      { role: "user", content: "填写表单", timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "crash-before-handoff",
            name: "request_handoff",
            arguments: { prompt: "请手动验证" },
          },
        ],
        api: "openai-responses",
        provider: "openai-compatible",
        model: "mock",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "toolUse",
        timestamp: 2,
      },
    ];
    await runtime.checkpoint(runId, started.run.epoch, crashCheckpoint);
    const pageRef = { current: makePage("https://shop.example.com/verify", "验证", "验证码") };
    const counters = { observes: 0, handoffs: 0, inputs: 0 };
    const unusedModel = createMockPiModel(() => {
      throw new Error("model should not be called during mid-tool crash replay");
    });

    await assert.rejects(
      runWorkbenchPi(
        unusedModel,
        makePort(runtime, runId, started.run.epoch, convId, pageRef, counters),
        "填写表单",
        [],
        new AbortController().signal,
        await runtime.context(runId),
        undefined,
        await runtime.recovery.checkpoint(runId),
      ),
      /handoff_suspended/,
    );
    assert.equal(counters.handoffs, 1);
    const paired = await runtime.recovery.checkpoint(runId);
    assert.equal((paired.at(-1) as Record<string, unknown> | undefined)?.toolCallId, "crash-before-handoff");

    // 2. Resume and trigger requestInput -> verifies requestInput pairs its checkpoint & clears restoreCheckpoint.
    await runtime.reconcileControls(async () => {});
    await runtime.control(runId, meta(await version()), "resume");
    await runtime.reconcileControls(async () => {});
    const started2 = await runtime.start(runId);
    assert.ok(started2);

    await runtime.checkpoint(runId, started2.run.epoch, [
      { role: "user", content: "填写表单", timestamp: 10 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "ask-user-1",
            name: "request_input",
            arguments: { prompt: "收货地址填哪里？" },
          },
        ],
      },
    ]);
    await runtime.requestInput(runId, started2.run.epoch, "收货地址填哪里？");
    const afterInputExec = await runtime.getExecution(runId);
    assert.equal(afterInputExec.run.restoreCheckpoint, false);
    const afterInputCp = await runtime.recovery.checkpoint(runId);
    const inputTail = afterInputCp.at(-1) as Record<string, unknown> | undefined;
    assert.equal(inputTail?.role, "toolResult");
    assert.equal(inputTail?.toolCallId, "ask-user-1");
    assert.equal(inputTail?.toolName, "request_input");
  } finally {
    await store.close();
  }
});
