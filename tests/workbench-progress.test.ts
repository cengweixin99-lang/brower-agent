import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkspacePages } from "../apps/browser-worker/src/workbench/pages.ts";
import { gatewayServer } from "../apps/browser-worker/src/workbench/server.ts";
import { createExecution } from "../apps/worker/src/workbench/activity.ts";
import { chromium } from "../packages/browser/src/workbench.ts";
import type {
  ChatSnapshot,
  ChatTurn,
  PageState,
  Progress,
  ToolReceipt,
} from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";
import { verifyTurn } from "../packages/runtime/src/domain/chat-verification.ts";
import { chatSite } from "./fixtures/sites/chat.ts";

test("round evidence excludes history, partial replies and unrelated user turns", () => {
  const turn: ChatTurn = {
    id: randomUUID(),
    question: "question",
    status: "sending",
    actionId: randomUUID(),
    baseline: ["old"],
    userId: null,
    replyId: null,
    reply: "",
    candidate: "",
    candidateAt: 0,
    evidence: [],
  };
  const chat: ChatSnapshot = {
    thread: "local",
    draft: "",
    busy: false,
    messages: [{ id: "old", role: "assistant", text: "old answer", complete: true }],
  };
  verifyTurn(turn, chat, "o1", 1000);
  assert.equal(turn.status, "sending");
  chat.messages.push(
    { id: "user", role: "user", text: "question", complete: true },
    { id: "reply", role: "assistant", text: "partial", complete: false },
  );
  verifyTurn(turn, chat, "o2", 2000);
  assert.equal(turn.status, "sent");
  const reply = chat.messages[2];
  assert.ok(reply);
  reply.complete = true;
  verifyTurn(turn, chat, "o3", 3000);
  assert.equal(turn.status, "sent");
  reply.text = "changed";
  verifyTurn(turn, chat, "o4", 3400);
  assert.equal(turn.status, "sent");
  chat.messages.splice(2, 0, { id: "other", role: "user", text: "unrelated", complete: true });
  verifyTurn(turn, chat, "o5", 4000);
  assert.equal(turn.status, "sent");
  chat.messages.splice(2, 1);
  verifyTurn(turn, chat, "o6", 4500);
  verifyTurn(turn, chat, "o7", 4800);
  assert.equal(turn.status, "verified");
  assert.deepEqual(turn.evidence, ["o7", "user", "reply"]);
});

test("R5: actual dynamic chat sends, complete replies and bounded no-progress recovery", {
  timeout: 180000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_progress_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const site = chatSite();
  await new Promise<void>((r) => site.server.listen(0, "127.0.0.1", r));
  const address = site.server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  await mkdir(".data", { recursive: true });
  const root = await mkdtemp(`${process.cwd()}/.data/r5-`);
  const pages = new WorkspacePages(root, [origin], [origin], [`${origin}/chat`]);
  await pages.initialize(process.env.PBA_DESKTOP_BRIDGE_FILE);
  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  const gateway = await server.listen({ host: "127.0.0.1", port: 0 });
  const execute = createExecution(runtime, gateway, token, origin);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  async function post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${gateway}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json() as Promise<T>;
  }
  async function until(read: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
      if (await read()) return;
      await delay(50);
    }
    throw new Error("state timeout");
  }
  const profile = await runtime.createProfile(meta(), "R5 local");
  async function create(goal: string) {
    const id = await runtime.createConversation(meta(), profile, goal);
    const view = () => runtime.view(id);
    await until(async () => (await view()).browser.instanceId !== null);
    if (process.env.PBA_DESKTOP_BRIDGE_FILE) {
      const bridge = JSON.parse(await readFile(process.env.PBA_DESKTOP_BRIDGE_FILE, "utf8")) as {
        cdpUrl: string;
      };
      const browser = await chromium.connectOverCDP(bridge.cdpUrl);
      try {
        for (const page of browser.contexts().flatMap((c) => c.pages())) {
          if (
            !page.url().startsWith(process.env.PBA_DESKTOP_UI_URL ?? "missing") ||
            !(await page.evaluate(() => Boolean(window.desktopBrowser)).catch(() => false))
          )
            continue;
          const v = await view();
          await page.evaluate(
            async ({ sessionId, profileId }) => {
              await window.desktopBrowser?.command({
                type: "focusSession",
                browserSessionId: sessionId,
                profileId,
                url: null,
              });
              window.desktopBrowser?.bounds({ x: 20, y: 20, width: 1000, height: 700, visible: true });
              await window.desktopBrowser?.state();
            },
            { sessionId: v.browser.id, profileId: profile },
          );
          break;
        }
      } finally {
        await browser.close();
      }
    }
    const runId = await runtime.message(id, meta((await view()).conversation.version), goal);
    const stop = async () => {
      await runtime.stop(runId, meta((await view()).conversation.version));
      await until(async () => (await view()).lease.state === "idle");
    };
    return { id, runId, view, stop };
  }
  async function scenario(name: string, work: () => Promise<void>) {
    let failure: unknown;
    await t.test(name, async () => {
      try {
        await work();
      } catch (e) {
        failure = e;
        throw e;
      }
    });
    if (failure) throw failure;
  }
  try {
    await scenario(
      "three rounds: replaced contenteditable, long nested pane, streaming replies, exactly three POSTs",
      async () => {
        const c = await create("三轮聊天");
        await execute(c.runId, new AbortController().signal);
        const result = await c.view();
        assert.equal(result.runs.at(-1)?.status, "completed", JSON.stringify(result.runs));
        assert.equal(site.received.length, 3);
        const turns = result.progress[0]?.turns;
        assert.ok(turns);
        assert.deepEqual(
          turns.map((t) => t.status),
          ["verified", "verified", "verified"],
        );
        assert.deepEqual(
          site.received.map((r) => r.text),
          turns.map((t) => t.question),
        );
        assert.equal(new Set(turns.map((t) => t.replyId)).size, 3);
        assert.ok(turns.every((t) => t.evidence.length === 3 && t.reply.includes("最终结尾")));
        assert.equal(result.actions.filter((a) => a.request.type === "scroll").length, 0);
        assert.equal(result.actions.filter((a) => a.request.type === "fill").length, 3);
        assert.match(result.messages.at(-1)?.text ?? "", /已核实 3 轮/);
      },
    );
    await scenario("lost activity receipt resumes original send without duplicate submission", async () => {
      const c = await create("三轮聊天");
      let crashed = false;
      const flaky = createExecution(runtime, gateway, token, origin, async (stage, _id, value) => {
        if (
          !crashed &&
          stage === "after_receipt" &&
          value &&
          typeof value === "object" &&
          "type" in value &&
          value.type === "chat_send"
        ) {
          crashed = true;
          throw new Error("simulated_activity_transport_loss");
        }
      });
      const before = site.received.length;
      await assert.rejects(flaky(c.runId, new AbortController().signal), /simulated_activity_transport_loss/);
      await execute(c.runId, new AbortController().signal, true);
      assert.equal((await c.view()).runs.at(-1)?.status, "completed");
      assert.equal(site.received.length - before, 3);
    });
    await scenario(
      "cancellation during receipt delivery resumes the original chat send exactly once",
      async () => {
        const c = await create("三轮聊天");
        const before = site.received.length;
        for (const retry of [false, true]) {
          const activity = new AbortController();
          const interrupted = createExecution(runtime, gateway, token, origin, async (stage, _id, detail) => {
            if (
              stage === "after_receipt" &&
              detail &&
              typeof detail === "object" &&
              "type" in detail &&
              detail.type === "chat_send"
            ) {
              activity.abort();
              activity.signal.throwIfAborted();
            }
          });
          await assert.rejects(interrupted(c.runId, activity.signal, retry), { name: "AbortError" });
          const state = await c.view();
          assert.equal(state.runs.at(-1)?.status, "running");
          assert.equal(site.received.length - before, 1);
          const action = await runtime.permissions.pending(c.runId);
          assert.ok(action && action.request.type === "chat_send" && action.outcome === "succeeded");
          assert.ok(action.continuation);
          assert.deepEqual(await runtime.recovery.checkpoint(c.runId), action.continuation);
          const message = {
            role: "toolResult",
            toolName: "browser_action",
            toolCallId: action.toolCallId,
            content: [{ type: "text", text: action.result }],
            details: { actionId: action.id },
            isError: false,
          };
          for (const conflict of [
            { isError: true },
            { content: [{ type: "text", text: "The operation was aborted" }] },
            { details: {} },
          ]) {
            await assert.rejects(
              runtime.checkpoint(c.runId, action.epoch, [
                ...action.continuation,
                { ...message, ...conflict },
              ]),
              /receipt_mismatch/,
            );
          }
          assert.deepEqual(await runtime.recovery.checkpoint(c.runId), action.continuation);
          assert.equal((await runtime.permissions.pending(c.runId))?.id, action.id);
        }
        await execute(c.runId, new AbortController().signal, true);
        const result = await c.view();
        const turns = result.progress[0]?.turns;
        assert.ok(turns && turns.length === 3 && turns.every((turn) => turn.status === "verified"));
        assert.deepEqual(
          site.received.slice(before).map((r) => r.text),
          turns.map((turn) => turn.question),
        );
        assert.equal(result.runs.at(-1)?.status, "completed");
        assert.equal(await runtime.permissions.pending(c.runId), null);
      },
    );
    await scenario("restoring an older aborted tool result keeps all later turns", async () => {
      const c = await create("legacy receipt");
      const e = await runtime.start(c.runId);
      assert.ok(e);
      const action = await runtime.prepareAction(c.runId, e.run.epoch, "old-call", { type: "wait" });
      await runtime.settle(action.id, "succeeded", "old receipt");
      const aborted = {
        role: "toolResult",
        toolName: "browser_action",
        toolCallId: action.toolCallId,
        isError: true,
        content: [{ type: "text", text: "The operation was aborted" }],
        timestamp: 123,
      };
      const later = { ...aborted, toolCallId: "unrelated" };
      await runtime.tx(async (tx) => {
        const saved = await tx.get("actions", action.id);
        assert.ok(saved);
        await tx.put("actions", { ...saved, replyPending: false });
        await tx.put("checkpoints", {
          ...runtime.entity(c.runId),
          runId: c.runId,
          epoch: e.run.epoch,
          messages: [aborted, later],
        });
      });
      const expected = [
        {
          ...aborted,
          details: { actionId: action.id },
          isError: false,
          content: [{ type: "text", text: "old receipt" }],
        },
        later,
      ];
      assert.deepEqual(await runtime.recovery.checkpoint(c.runId), expected);
      await runtime.prepareAction(c.runId, e.run.epoch, "next-call", { type: "wait" });
      assert.deepEqual((await runtime.permissions.pending(c.runId))?.continuation, expected);
      await c.stop();
    });
    await scenario("an unfinished draft cannot complete from a navigation receipt", async () => {
      const c = await create("将核对结果写入差异草稿");
      const e = await runtime.start(c.runId);
      assert.ok(e);
      const identity = { runId: c.runId, epoch: e.run.epoch };
      await post("/acquire", identity);
      await post("/action", { ...identity, toolCallId: "visit", action: { type: "navigate", url: origin } });
      await post("/complete", { ...identity, status: "completed", summary: "现在去填写。", error: null });
      const v = await c.view();
      assert.equal(v.runs.at(-1)?.status, "suspended");
      assert.match(v.progress[0]?.warning ?? "", /写入回执/);
      await c.stop();
    });
    await scenario("model success statement is rejected before any verified round", async () => {
      const c = await create("三轮聊天 提前完成");
      const before = site.received.length;
      await execute(c.runId, new AbortController().signal);
      await until(async () => (await c.view()).runs.at(-1)?.status === "suspended");
      const v = await c.view();
      assert.equal(v.runs.at(-1)?.status, "suspended");
      assert.equal(v.lease.state, "idle");
      assert.equal(v.runs.at(-1)?.reason, "no_progress");
      assert.match(v.progress[0]?.warning ?? "", /不能标为完成/);
      assert.equal(site.received.length, before);
      assert.equal(
        v.messages.some((m) => m.role === "assistant" && m.text.includes("模拟模型错误声明")),
        false,
      );
      await c.stop();
    });
    for (const mode of ["no-reply", "partial"] as const)
      await scenario(
        `${mode}: bounded waiting pauses without human control and retains current page`,
        async () => {
          site.setMode(mode);
          const c = await create("三轮聊天");
          const before = site.received.length;
          await execute(c.runId, new AbortController().signal);
          await until(
            async () =>
              (await c.view()).runs.at(-1)?.status === "suspended" && (await c.view()).lease.state === "idle",
          );
          const v = await c.view();
          assert.equal(v.runs.at(-1)?.status, "suspended");
          assert.equal(site.received.length - before, 1);
          assert.equal(v.progress[0]?.turns.filter((t) => t.status === "verified").length, 0);
          assert.ok(v.actions.filter((a) => a.request.type === "wait").length <= 12);
          assert.equal(v.browser.url, `${origin}/chat`);
          assert.ok(v.allowedCommands.includes("message"));
          if (mode === "no-reply") {
            site.setMode("normal");
            await runtime.control(c.runId, meta(v.conversation.version), "resume");
            await until(async () => (await c.view()).runs.at(-1)?.status === "queued");
            await execute(c.runId, new AbortController().signal);
            const resumed = await c.view();
            assert.equal(resumed.runs.at(-1)?.status, "completed");
            assert.equal(site.received.length - before, 3, "resume never resends round one");
            assert.equal(resumed.progress[0]?.turns.filter((t) => t.status === "verified").length, 3);
          }
          await c.stop();
          site.setMode("normal");
        },
      );
    await scenario("repeated scrolling is bounded and pauses without granting human control", async () => {
      const c = await create("三轮聊天 重复滚动");
      await execute(c.runId, new AbortController().signal);
      await until(
        async () =>
          (await c.view()).runs.at(-1)?.status === "suspended" && (await c.view()).lease.state === "idle",
      );
      const v = await c.view();
      assert.ok(v.actions.filter((a) => a.request.type === "scroll").length <= 5);
      assert.equal(v.runs.at(-1)?.status, "suspended");
      await c.stop();
    });
    await scenario("stale replaced input is a no-effect receipt; fresh observation can fill it", async () => {
      const c = await create("manual perception test");
      const e = await runtime.start(c.runId);
      assert.ok(e);
      const identity = { runId: c.runId, epoch: e.run.epoch };
      await post("/acquire", identity);
      await post("/action", {
        ...identity,
        toolCallId: "open",
        action: { type: "navigate", url: `${origin}/chat` },
      });
      const old = await post<PageState>("/observe", identity);
      const input = old.elements.find((el) => el.role === "textbox");
      assert.ok(input);
      await pages.pages
        .get(e.session.id)
        ?.page.locator("#prompt-textarea")
        .evaluate((el) => el.replaceWith(el.cloneNode(true)));
      const failed = await post<ToolReceipt>("/action", {
        ...identity,
        toolCallId: "stale",
        action: { type: "fill", target: input.target, text: "stale" },
      });
      assert.equal(failed.isError, true);
      assert.match(failed.result, /stale_observation/);
      const fresh = await post<PageState>("/observe", identity);
      const next = fresh.elements.find((el) => el.role === "textbox");
      assert.ok(next);
      const filled = await post<ToolReceipt>("/action", {
        ...identity,
        toolCallId: "fresh",
        action: { type: "fill", target: next.target, text: "fresh" },
      });
      assert.equal(filled.isError, false);
      assert.equal(filled.result, "fresh");
      // An unstructured Send click must not bypass the persisted chat plan.
      const ready = await post<PageState>("/observe", identity);
      const button = ready.elements.find((el) => el.name === "发送");
      assert.ok(button);
      const raw = await post<ToolReceipt>("/action", {
        ...identity,
        toolCallId: "raw-send",
        action: { type: "click", target: button.target },
      });
      assert.match(raw.result, /use_verified_chat_send/);
      const native = pages.pages.get(e.session.id)?.page;
      assert.ok(native);
      await native.evaluate(() => {
        const frame = document.createElement("iframe");
        frame.style.cssText = "position:fixed;top:0;right:0;width:300px;height:100px";
        frame.srcdoc = '<input aria-label="Frame field">';
        document.body.append(frame);
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;top:120px;right:0";
        host.attachShadow({ mode: "open" }).innerHTML = '<input aria-label="Shadow field">';
        document.body.append(host);
      });
      await native.frameLocator("iframe").getByRole("textbox", { name: "Frame field" }).waitFor();
      for (const name of ["Frame field", "Shadow field"]) {
        const snapshot = await post<PageState>("/observe", identity);
        const target = snapshot.elements.find((el) => el.name === name)?.target;
        assert.ok(target, `current observation includes ${name}`);
        const receipt: ToolReceipt = await post<ToolReceipt>("/action", {
          ...identity,
          toolCallId: name,
          action: { type: "fill", target, text: name },
        });
        assert.equal(receipt.result, name);
      }
      const plan = await post<Progress>("/chat-plan", { ...identity, questions: ["fresh"] });
      await native.evaluate(() => {
        const modal = document.createElement("div");
        modal.style.cssText = "position:fixed;inset:0;background:white;z-index:10000";
        modal.setAttribute("role", "dialog");
        modal.textContent = "Manual modal blocks Send";
        document.body.append(modal);
      });
      const blocked = await post<ToolReceipt>("/action", {
        ...identity,
        toolCallId: "covered-send",
        action: { type: "chat_send", turnId: plan.turns[0]?.id, text: "fresh" },
      });
      assert.equal(blocked.isError, true);
      const blockedState = await c.view();
      assert.equal(blockedState.actions.at(-1)?.outcome, "failed_no_effect");
      assert.equal(
        blockedState.progress[0]?.turns[0]?.status,
        "pending",
        "covered button was never dispatched",
      );
      await c.stop();
    });
    await scenario("new tool call IDs cannot repeat a submitted chat turn", async () => {
      const c = await create("semantic send deduplication");
      const e = await runtime.start(c.runId);
      assert.ok(e);
      const identity = { runId: c.runId, epoch: e.run.epoch };
      await post("/acquire", identity);
      await post("/action", {
        ...identity,
        toolCallId: "open",
        action: { type: "navigate", url: `${origin}/chat` },
      });
      const plan = await post<Progress>("/chat-plan", {
        ...identity,
        questions: ["same question"],
      });
      const turn = plan.turns[0];
      assert.ok(turn);
      const before = site.received.length;
      for (let attempt = 0; attempt < 2; attempt++) {
        const page = await post<PageState>("/observe", identity);
        const input = page.elements.find((el) => el.role === "textbox");
        assert.ok(input);
        await post("/action", {
          ...identity,
          toolCallId: `fill-${attempt}`,
          action: { type: "fill", target: input.target, text: turn.question },
        });
        const receipt: ToolReceipt = await post<ToolReceipt>("/action", {
          ...identity,
          toolCallId: `send-${attempt}`,
          action: { type: "chat_send", turnId: turn.id, text: turn.question },
        });
        assert.equal(receipt.isError, attempt === 1);
        if (attempt === 1) assert.match(receipt.result, /chat_turn_not_dispatchable/);
        await delay(1000);
      }
      assert.equal(site.received.length - before, 1);
      await c.stop();
    });
    await scenario("observation budget yields a resumable pause with explicit usage", async () => {
      const c = await create("budget verification");
      const e = await runtime.start(c.runId);
      assert.ok(e);
      const identity = { runId: c.runId, epoch: e.run.epoch };
      await post("/acquire", identity);
      for (let i = 0; i < 33; i++) await post("/observe", identity);
      await until(
        async () =>
          (await c.view()).runs.at(-1)?.status === "suspended" && (await c.view()).lease.state === "idle",
      );
      const v = await c.view();
      assert.equal(v.runs.at(-1)?.status, "suspended");
      assert.match(v.progress[0]?.warning ?? "", /32.*32/);
      assert.equal(v.actions.length, 0);
      await runtime.control(c.runId, meta(v.conversation.version), "resume");
      await until(async () => (await c.view()).runs.at(-1)?.status === "queued");
      const resumed = (await c.view()).progress[0];
      assert.equal(resumed?.limit, 65);
      assert.equal(resumed?.warning, null);
      await c.stop();
    });
    if (process.env.PBA_DESKTOP_BRIDGE_FILE)
      await scenario("more than twelve conversations retain separate native pages", async () => {
        const original = pages.pages.values().next().value;
        assert.ok(original);
        const thread = (await original.chat.snapshot())?.thread;
        while (pages.pages.size < 14) {
          const id = await runtime.createConversation(meta(), profile, "capacity regression");
          await until(async () => (await runtime.view(id)).browser.instanceId !== null);
        }
        assert.equal((await original.chat.snapshot())?.thread, thread);
      });
  } finally {
    await server.close();
    await pages.close();
    site.server.closeAllConnections();
    await new Promise<void>((r) => site.server.close(() => r()));
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
