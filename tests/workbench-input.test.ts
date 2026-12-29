import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkspacePages } from "../apps/browser-worker/src/workbench/pages.ts";
import { gatewayServer } from "../apps/browser-worker/src/workbench/server.ts";
import { createExecution } from "../apps/worker/src/workbench/activity.ts";
import { createMockPiModel } from "../packages/agent/src/pi/testing.ts";
import type { BrowserControl, PageState } from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";

const meta = (version = 0) => ({ commandId: randomUUID(), expectedVersion: version });

test("local Pi-worker-gateway flow asks, waits, then fills the same page once with the supplied answer", {
  timeout: 30000,
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_input_flow_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const site = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end('<title>Local form</title><form><label>备注<input name="note"></label></form>');
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const address = site.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(`${process.cwd()}/.data/input-flow-`);
  const pages = new WorkspacePages(root, [origin], [], [], []);
  await pages.initialize(); // Always headless fixture; never attach the daily desktop.
  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  const gateway = await server.listen({ host: "127.0.0.1", port: 0 });
  let calls = 0;
  let questionObservation = "";
  const model = createMockPiModel((context) => {
    calls++;
    const message = context.messages.findLast(
      (m) =>
        m.role === "user" && typeof m.content === "string" && m.content.startsWith("Current workspace:\n"),
    );
    assert.ok(message?.role === "user" && typeof message.content === "string");
    const workspace = JSON.parse(message.content.slice("Current workspace:\n".length)) as {
      page: Omit<PageState, "elements"> & { elements?: PageState["elements"]; tree?: string };
      progress: { instructions: string[] };
    };
    if (!workspace.page.url.startsWith(origin))
      return { tool: "browser_action", args: { action: { type: "navigate", url: origin } } };
    if (!workspace.progress.instructions.includes("下周联系")) {
      questionObservation = workspace.page.id;
      return { tool: "request_input", args: { prompt: "备注需要填写什么内容？" } };
    }
    if (!workspace.page.formPlan)
      return {
        tool: "browser_action",
        args: { action: { type: "form_plan", fields: [{ field: "备注", value: "下周联系" }] } },
      };
    const treeLine = workspace.page.tree
      ?.split("\n")
      .find((line) => line.includes(`${JSON.stringify("备注")} [`));
    const refMatch = treeLine ? /\bref=(e\d+)\b/.exec(treeLine) : null;
    const fieldRef = refMatch?.[1];
    assert.ok(fieldRef, "expected compact ref for 备注 field in page.tree");
    if (!treeLine?.includes(`val=${JSON.stringify("下周联系")}`)) {
      assert.notEqual(workspace.page.id, questionObservation);
      return {
        tool: "browser_action",
        args: { action: { type: "fill", ref: fieldRef, text: "下周联系" } },
      };
    }
    const verified = context.messages.findLast(
      (m) => m.role === "toolResult" && m.toolName === "browser_action",
    );
    if (
      verified?.role !== "toolResult" ||
      !verified.content.some(
        (c) => c.type === "text" && c.text.includes('"kind":"form_verification","complete":true'),
      )
    )
      return { tool: "browser_action", args: { action: { type: "verify_form" } } };
    return { tool: "finish_task", args: { summary: "已按补充信息填写备注，未提交表单。" } };
  });
  const execute = createExecution(runtime, gateway, token, origin, undefined, undefined, undefined, {
    create: () => model,
    limit: 1_000_000,
    maxRequests: 16,
    pricing: {
      provider: model.model.provider,
      model: model.model.id,
      version: "input-fixture",
      currency: "TEST",
      rates: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
    },
  });
  const until = async (predicate: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await predicate()) return;
      await delay(50);
    }
    throw new Error("input fixture state timeout");
  };
  try {
    assert.equal(
      (await server.inject({ method: "POST", url: "/request-input", payload: {} })).statusCode,
      401,
    );
    const profile = await runtime.createProfile(meta(), "local");
    const conversation = await runtime.createConversation(meta(), profile, "备注");
    await until(async () => (await runtime.view(conversation)).browser.instanceId !== null);
    const runId = await runtime.message(
      conversation,
      meta((await runtime.view(conversation)).conversation.version),
      "填写备注，不提交表单",
    );
    await execute(runId, new AbortController().signal);
    await until(async () => (await runtime.getExecution(runId)).run.status === "suspended");
    const waiting = await runtime.view(conversation);
    assert.equal(waiting.runs[0]?.reason, "input");
    assert.equal(waiting.lease.state, "idle");
    assert.equal(waiting.actions.filter((a) => a.request.type === "fill").length, 0);
    assert.equal(waiting.messages.at(-1)?.text, "备注需要填写什么内容？");
    const page = pages.pages.get(waiting.browser.id)?.page;
    assert.ok(page);
    assert.equal(await page.locator("input").inputValue(), "");
    const pausedCalls = calls;
    assert.deepEqual(await execute(runId, new AbortController().signal), { retryAfterMs: 1500 });
    assert.equal(calls, pausedCalls, "waiting incurs no further model call");
    await runtime.message(conversation, meta(waiting.conversation.version), "下周联系");
    await execute(runId, new AbortController().signal);
    const done = await runtime.view(conversation);
    assert.equal(done.runs.length, 1);
    assert.equal(done.runs[0]?.status, "completed");
    assert.equal(done.runs[0]?.goal, "填写备注，不提交表单");
    assert.equal(done.actions.filter((a) => a.request.type === "navigate").length, 1);
    assert.equal(done.actions.filter((a) => a.request.type === "fill").length, 1);
    assert.ok(done.actions.every((a) => a.outcome === "succeeded"));
    assert.equal(await page.locator("input").inputValue(), "下周联系");
    assert.equal(done.messages.filter((m) => m.text === "备注需要填写什么内容？").length, 1);
    assert.equal(done.approvals.length, 0);
    assert.equal(done.costs[0]?.unknownMicros, 0);
  } finally {
    await server.close();
    await pages.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("clarification resumes the same task without human control or bypassing revocation", async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_input_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const modes: BrowserControl[] = [];
  const apply = async (_e: unknown, mode: BrowserControl) => {
    modes.push(mode);
  };
  try {
    const profile = await runtime.createProfile(meta(), "input fixture");
    async function start() {
      const conversation = await runtime.createConversation(meta(), profile, "clarification");
      const id = await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "填写备注，不提交表单",
      );
      const e = await runtime.start(id);
      assert.ok(e);
      return { conversation, id, epoch: e.run.epoch };
    }
    async function stop(id: string, conversation: string) {
      await runtime.stop(id, meta((await runtime.view(conversation)).conversation.version));
      await runtime.reconcileControls(apply);
    }
    for (const early of [false, true])
      await t.test(early ? "reply races with drain" : "reply after durable suspension", async () => {
        const { conversation, id, epoch } = await start();
        const prepared = await runtime.prepareAction(id, epoch, "undispatched", { type: "wait" });
        await runtime.requestInput(id, epoch, "备注需要填写什么内容？");
        await assert.rejects(runtime.assertCurrent(id, epoch), /execution_revoked/);
        await assert.rejects(runtime.requestInput(id, epoch, "duplicate question"), /execution_revoked/);
        if (!early) {
          await runtime.reconcileControls(apply);
          const view = await runtime.view(conversation);
          assert.equal(view.runs[0]?.reason, "input");
          assert.equal(view.runs[0]?.status, "suspended");
          assert.equal(view.lease.state, "idle");
          assert.ok(!view.allowedCommands.includes("resume"));
          assert.equal(await runtime.start(id), null);
          await assert.rejects(
            runtime.control(id, meta(view.conversation.version), "resume"),
            /command_not_available/,
          );
        }
        const reply = meta((await runtime.view(conversation)).conversation.version);
        assert.equal(await runtime.message(conversation, reply, "下周联系"), id);
        assert.equal(await runtime.message(conversation, reply, "下周联系"), id);
        await runtime.reconcileControls(apply);
        let view = await runtime.view(conversation);
        assert.equal(view.runs.length, 1);
        assert.equal(view.runs[0]?.status, "queued");
        assert.equal(view.runs[0]?.goal, "填写备注，不提交表单");
        assert.equal(view.runs[0]?.restoreCheckpoint, false);
        assert.equal(view.messages.filter((m) => m.text === "下周联系").length, 1);
        assert.equal(view.messages.filter((m) => m.role === "assistant").length, 1);
        assert.deepEqual((await runtime.context(id)).instructions, ["填写备注，不提交表单", "下周联系"]);
        assert.equal(view.actions.find((a) => a.id === prepared.id)?.outcome, "failed_no_effect");
        const resumed = await runtime.start(id);
        assert.ok(resumed && resumed.run.epoch > epoch);
        await runtime.finish(id, epoch, "completed", "late stale completion", null, apply);
        view = await runtime.view(conversation);
        assert.equal(view.runs[0]?.status, "running");
        assert.ok(!modes.includes("human"));
        await stop(id, conversation);
      });
    await t.test("ordinary pause is not resumed by a message", async () => {
      const { conversation, id } = await start();
      await runtime.control(id, meta((await runtime.view(conversation)).conversation.version), "pause");
      await runtime.reconcileControls(apply);
      await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "新增说明",
      );
      assert.equal((await runtime.getExecution(id)).run.reason, "paused");
      assert.equal((await runtime.getExecution(id)).run.status, "suspended");
      await stop(id, conversation);
    });
    await t.test("stop wins over an outstanding question and stale question cannot reopen it", async () => {
      const { conversation, id, epoch } = await start();
      await assert.rejects(runtime.requestInput(id, epoch, " "), /invalid_text/);
      await runtime.requestInput(id, epoch, "需要哪个选项？");
      await stop(id, conversation);
      await assert.rejects(runtime.requestInput(id, epoch, "late question"), /execution_revoked/);
      assert.equal((await runtime.getExecution(id)).run.status, "stopped");
    });
    await t.test("unknown effects override clarification, including a reply before drain", async () => {
      const { conversation, id, epoch } = await start();
      const action = await runtime.prepareAction(id, epoch, "unknown", { type: "wait" });
      await runtime.permissions.admit(
        action.id,
        {
          profileId: profile,
          documentId: "wait",
          url: "https://fixture.example/",
          fingerprint: "digest",
          label: "wait",
          preview: "",
        },
        { level: "L0", decision: "allow", reason: "read" },
        apply,
      );
      await runtime.dispatch(action.id);
      await runtime.settle(action.id, "unknown", "receipt missing");
      await runtime.requestInput(id, epoch, "需要哪个选项？");
      await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "选项一",
      );
      await runtime.reconcileControls(apply);
      const e = await runtime.getExecution(id);
      assert.equal(e.run.reason, "uncertain_action");
      assert.equal(e.lease.state, "quarantined");
      assert.equal(await runtime.start(id), null);
      await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "再补充",
      );
      assert.equal((await runtime.getExecution(id)).run.reason, "uncertain_action");
      await stop(id, conversation);
      assert.equal((await runtime.getExecution(id)).lease.state, "quarantined");
    });
  } finally {
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
  }
});
