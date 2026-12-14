import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createExecution } from "../apps/worker/src/workbench/activity.ts";
import { createMockPiModel } from "../packages/agent/src/pi/testing.ts";
import {
  type BrowserAction,
  type PageState,
  type PriceSchedule,
  record,
} from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";

// Exercise the real activity, Pi, ledger and recovery boundary. Only the model
// and browser transport are fixtures; no remote provider or external write.
test("model recovery survives executor replacement without repeating a committed write", {
  timeout: 60000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_model_retry_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  let written = "";
  let writes = 0;
  let handoffs = 0;
  const target = {
    observationId: randomUUID(),
    documentId: randomUUID(),
    frameId: randomUUID(),
    elementId: "draft",
  };
  const page = (): PageState => ({
    id: target.observationId,
    url: "https://fixture.invalid/draft",
    title: "Fixture",
    text: "草稿",
    elements: [{ name: "草稿", role: "textbox", value: written, target }],
  });
  const gateway = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const input = record(JSON.parse(body));
      const runId = String(input.runId),
        epoch = Number(input.epoch);
      let result: unknown = {};
      switch (req.url) {
        case "/acquire":
          await runtime.assertCurrent(runId, epoch);
          break;
        case "/observe":
          await runtime.assertCurrent(runId, epoch);
          result = page();
          break;
        case "/recover":
          result = await runtime.recovery.retry(runId, epoch, true, async () => {});
          break;
        case "/complete":
          await runtime.finish(
            runId,
            epoch,
            input.status === "completed" ? "completed" : "failed",
            String(input.summary),
            typeof input.error === "string" ? input.error : null,
            async () => {},
          );
          break;
        case "/action": {
          const action = await runtime.prepareAction(
            runId,
            epoch,
            String(input.toolCallId),
            input.action as BrowserAction,
          );
          assert.equal(action.phase, "prepared", "a committed action must not be dispatched again");
          action.phase = "ready";
          action.permission = { level: "L1", decision: "allow", reason: "fixture" };
          await runtime.tx((tx) => tx.put("actions", action));
          await runtime.dispatch(action.id);
          assert.equal(action.request.type, "fill");
          if (action.request.type === "fill") written = action.request.text;
          writes++;
          await runtime.settle(action.id, "succeeded", written);
          result = { actionId: action.id, state: "done", result: written, isError: false };
          break;
        }
        case "/handoff":
          handoffs++;
          throw new Error("unexpected_human_handoff");
        default:
          throw new Error(`unexpected route ${req.url}`);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const address = gateway.address();
  assert.ok(address && typeof address !== "string");
  try {
    for (const scenario of ["recover", "persistent", "permission", "budget", "stop"] as const) {
      await t.test(scenario, async () => {
        written = "";
        writes = 0;
        let requests = 0;
        const model = createMockPiModel((context) => {
          requests++;
          if (scenario === "recover") {
            if (requests === 1)
              return { tool: "browser_action", args: { action: { type: "fill", target, text: "Durable" } } };
            if (requests >= 4) {
              assert.ok(
                context.messages.some((m) => m.role === "toolResult" && m.toolName === "browser_action"),
                "restore the successful write receipt",
              );
              assert.equal(written, "Durable");
              return { tool: "finish_task", args: { summary: "已写入草稿 Durable。" } };
            }
          }
          return {
            error:
              scenario === "permission"
                ? "model_stream_provider_error:permission"
                : "model_timeout:first_event",
          };
        });
        const pricing: PriceSchedule = {
          provider: model.model.provider,
          model: model.model.id,
          version: "fixture",
          currency: "TOKENS",
          rates: { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 1000000 },
        };
        const profile = await runtime.createProfile(meta(), "fixture");
        const conversation = await runtime.createConversation(meta(), profile, scenario);
        const runId = await runtime.message(
          conversation,
          meta((await runtime.view(conversation)).conversation.version),
          scenario === "recover" ? "填写草稿 Durable" : "检查当前页面",
        );
        // A fresh activity closure models replacement; all limits live in the DB.
        const execute = () =>
          createExecution(
            runtime,
            `http://127.0.0.1:${address.port}`,
            "fixture",
            "",
            undefined,
            undefined,
            undefined,
            { create: () => model, pricing, limit: 1000000, maxRequests: scenario === "budget" ? 1 : 20 },
          );
        let result = await execute()(runId, new AbortController().signal);
        if (scenario === "stop") {
          assert.equal(typeof result, "object");
          await runtime.stop(runId, meta((await runtime.view(conversation)).conversation.version));
          await runtime.reconcileControls(async () => {});
          assert.equal(await execute()(runId, new AbortController().signal), "end");
          assert.equal(requests, 1);
          return;
        }
        while (typeof result === "object") {
          const before = requests;
          const state = (await runtime.getExecution(runId)).run;
          assert.equal(state.status, "running");
          assert.ok(state.modelRecovery?.retryAt);
          await store.initialize();
          const duplicate = await execute()(runId, new AbortController().signal);
          assert.equal(typeof duplicate, "object", "respect persisted backoff after restart");
          assert.equal(requests, before);
          await delay(Math.max(0, state.modelRecovery.retryAt - Date.now()) + 20);
          result = await execute()(runId, new AbortController().signal);
        }
        await runtime.reconcileControls(async () => {});
        const view = await runtime.view(conversation);
        assert.equal(handoffs, 0);
        assert.equal(view.lease.state, "idle");
        if (scenario === "recover") {
          assert.equal(result, "end");
          assert.equal(view.runs[0]?.status, "completed");
          assert.equal(requests, 4);
          assert.equal(writes, 1);
          assert.equal(view.actions.length, 1);
          assert.equal(view.costs[0]?.unknownRequests, 2);
          assert.equal(view.runs[0]?.modelRecovery?.total, 2);
          assert.equal(view.runs[0]?.modelRecovery?.consecutive, 0);
        } else {
          assert.equal(view.runs[0]?.status, "suspended");
          assert.equal(view.runs[0]?.reason, "model_error");
          assert.ok(view.allowedCommands.includes("resume"));
          assert.equal(requests, scenario === "persistent" ? 3 : 1);
          assert.equal(view.costs[0]?.unknownRequests, requests);
          assert.ok((view.costs[0]?.unknownMicros ?? 0) > 0);
          assert.equal(writes, 0);
          await runtime.stop(runId, meta(view.conversation.version));
          await runtime.reconcileControls(async () => {});
        }
      });
    }
    await t.test("Retry-After, duplicate failure receipts and run-wide recovery limit", async () => {
      const profile = await runtime.createProfile(meta(), "limits");
      const conversation = await runtime.createConversation(meta(), profile, "limits");
      const runId = await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "test limits",
      );
      const execution = await runtime.start(runId);
      assert.ok(execution);
      const epoch = execution.run.epoch;
      const pricing: PriceSchedule = {
        provider: "local",
        model: "local",
        version: "test",
        currency: "TOKENS",
        rates: { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 1000000 },
      };
      await runtime.billing.configure(runId, epoch, "TOKENS", 100000);
      for (let i = 0; i < 7; i++) {
        const id = await runtime.billing.reserve(
          randomUUID(),
          runId,
          epoch,
          { provider: "local", model: "local", inputTokens: 100, outputTokens: 100 },
          pricing,
          100000,
        );
        await runtime.billing.dispatch(id, runId, epoch);
        await runtime.billing.settle(id, runId, null, "provider_interrupted");
        const before = Date.now();
        const next = await runtime.recovery.modelFailure(runId, epoch, id, true, "测试恢复上限", 12500);
        if (i < 6) {
          assert.ok(next && next >= before + 12500);
          assert.equal(await runtime.recovery.modelFailure(runId, epoch, id, true, "duplicate"), next);
          assert.equal((await runtime.getExecution(runId)).run.modelRecovery?.total, i + 1);
          // A later complete model response resets the step counter, not the run counter.
          await runtime.recovery.modelSucceeded(runId, epoch);
        } else assert.equal(next, null);
      }
      await runtime.reconcileControls(async () => {});
      const view = await runtime.view(conversation);
      assert.equal(view.runs[0]?.reason, "model_error");
      assert.equal(view.runs[0]?.modelRecovery?.total, 6);
      assert.equal(view.costs[0]?.unknownRequests, 7);
      assert.equal(view.costs[0]?.unknownMicros, 1400);
      await runtime.stop(runId, meta(view.conversation.version));
      await runtime.reconcileControls(async () => {});
    });
    await t.test(
      "manual pause preserves facts, while a new instruction invalidates the old continuation",
      async () => {
        const profile = await runtime.createProfile(meta(), "pause facts");
        const conversation = await runtime.createConversation(meta(), profile, "pause facts");
        const version = async () => (await runtime.view(conversation)).conversation.version;
        const runId = await runtime.message(conversation, meta(await version()), "original task");
        const execution = await runtime.start(runId);
        assert.ok(execution);
        const messages = [{ role: "user", content: "saved page evidence", timestamp: 0 }];
        await runtime.checkpoint(runId, execution.run.epoch, messages);
        await runtime.control(runId, meta(await version()), "pause");
        await runtime.reconcileControls(async () => {});
        await runtime.control(runId, meta(await version()), "resume");
        await runtime.reconcileControls(async () => {});
        const resumed = await runtime.start(runId);
        assert.ok(resumed?.run.restoreCheckpoint);
        assert.deepEqual(await runtime.recovery.checkpoint(runId), messages);
        await runtime.control(runId, meta(await version()), "pause");
        await runtime.reconcileControls(async () => {});
        await runtime.message(conversation, meta(await version()), "changed task");
        assert.equal((await runtime.getExecution(runId)).run.restoreCheckpoint, false);
        await runtime.stop(runId, meta(await version()));
        await runtime.reconcileControls(async () => {});
      },
    );
  } finally {
    gateway.closeAllConnections();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
  }
});
