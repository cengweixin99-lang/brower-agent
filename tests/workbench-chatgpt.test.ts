import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkspacePages } from "../apps/browser-worker/src/workbench/pages.ts";
import { gatewayServer } from "../apps/browser-worker/src/workbench/server.ts";
import { createExecution } from "../apps/worker/src/workbench/activity.ts";
import { chromium } from "../packages/browser/src/workbench.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";
import { chatGptSite } from "./fixtures/sites/chatgpt.ts";

// No requests to chatgpt.com and no paid model: actual Pi loop + gateway + DOM
// adapter + PostgreSQL run against loopback-only page and faux provider.
test("ChatGPT adapter: three rounds, initial URL transition, handoff and costs", {
  timeout: 180000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_chatgpt_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID),
    site = chatGptSite();
  await new Promise<void>((r) => site.server.listen(0, "127.0.0.1", r));
  const address = site.server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`,
    root = await mkdtemp(`${process.cwd()}/.data/r5-chatgpt-`);
  const pages = new WorkspacePages(root, [origin], [origin], [], [origin]);
  await pages.initialize(process.env.PBA_DESKTOP_BRIDGE_FILE);
  const token = randomUUID(),
    server = gatewayServer(runtime, pages, token);
  server.addHook("onError", async (_request, _reply, error) => {
    t.diagnostic(error.stack ?? error.message);
  });
  const gateway = await server.listen({ host: "127.0.0.1", port: 0 });
  const execute = createExecution(runtime, gateway, token, origin, undefined, 1_000_000, "/");
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  const profile = await runtime.createProfile(meta(), "ChatGPT offline");
  async function until(read: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
      if (await read()) return;
      await delay(50);
    }
    throw new Error("state timeout");
  }
  async function create(goal = "三轮聊天") {
    const id = await runtime.createConversation(meta(), profile, goal),
      view = () => runtime.view(id);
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
            { sessionId: (await view()).browser.id, profileId: profile },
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
  t.afterEach(async () => {
    for (const c of await runtime.conversations()) {
      const v = await runtime.view(c.id);
      for (const run of v.runs.filter((r) => !["completed", "failed", "stopped"].includes(r.status))) {
        await runtime.stop(run.id, meta((await runtime.view(c.id)).conversation.version));
        await until(async () => (await runtime.view(c.id)).lease.state === "idle");
      }
    }
    site.setMode("normal");
  });
  try {
    await t.test(
      "hydration waits without model calls, then completes three actual sends using fresh targets",
      async () => {
        site.setMode("delayed");
        const c = await create(),
          before = site.received.length;
        const running = execute(c.runId, new AbortController().signal);
        const workspace = pages.pages.get((await c.view()).browser.id);
        assert.ok(workspace);
        await until(async () => (await workspace.chat.snapshot())?.status === "loading");
        assert.equal((await c.view()).costs[0]?.requests, 1);
        await delay(600);
        assert.equal((await c.view()).costs[0]?.requests, 1, "no model request pays to poll hydration");
        await running;
        const v = await c.view();
        assert.equal(v.runs[0]?.status, "completed");
        assert.deepEqual(
          v.progress[0]?.turns.map((t) => t.status),
          ["verified", "verified", "verified"],
        );
        assert.equal(site.received.length - before, 3);
        assert.equal(v.actions.filter((a) => a.request.type === "navigate").length, 1);
        assert.ok(v.actions.every((a) => a.outcome === "succeeded"));
        assert.equal(v.messages.filter((m) => m.role === "user").length, 1);
      },
    );
    await t.test(
      "permanent loading reaches a bounded idle pause with page preserved and zero sends",
      async () => {
        site.setMode("loading");
        const c = await create(),
          before = site.received.length,
          started = performance.now();
        await execute(c.runId, new AbortController().signal);
        await until(async () => (await c.view()).lease.state === "idle");
        const elapsed = performance.now() - started,
          v = await c.view();
        assert.ok(elapsed >= 10000 && elapsed < 18000, `bounded wait: ${elapsed}`);
        assert.equal(v.runs[0]?.status, "suspended");
        assert.equal(v.runs[0]?.reason, "no_progress");
        assert.match(v.progress[0]?.warning ?? "", /加载等待已超时/);
        assert.equal(v.costs[0]?.requests, 1);
        assert.equal(site.received.length, before);
        assert.equal(v.actions.length, 1);
        assert.equal(v.browser.url, `${origin}/`);
        assert.equal(pages.pages.get(v.browser.id)?.page.isClosed(), false);
      },
    );
    await t.test(
      "stop revokes a loading wait without waiting for its deadline or emitting another model call",
      async () => {
        site.setMode("loading");
        const c = await create(),
          before = site.received.length;
        const running = execute(c.runId, new AbortController().signal);
        const workspace = pages.pages.get((await c.view()).browser.id);
        assert.ok(workspace);
        await until(async () => (await workspace.chat.snapshot())?.status === "loading");
        const started = performance.now();
        await c.stop();
        await running;
        assert.ok(performance.now() - started < 2000);
        const v = await c.view();
        assert.equal(v.runs[0]?.status, "stopped");
        assert.equal(v.costs[0]?.requests, 1);
        assert.equal(site.received.length, before);
        assert.equal(workspace.page.isClosed(), false);
      },
    );
    await t.test(
      "three actual POSTs, paired complete replies, stable /c identity, persistent cost receipt",
      async () => {
        const c = await create(),
          beforeSends = site.received.length;
        const page = pages.pages.get((await c.view()).browser.id)?.page;
        assert.ok(page);
        const screenshot = page.screenshot.bind(page);
        let navigations = 0;
        page.screenshot = async (options) => {
          if (page.url().includes("/c/") && navigations < 2) {
            navigations++;
            await page.evaluate(
              (n) => history.replaceState(null, "", `${location.pathname}?render=${n}`),
              navigations,
            );
          }
          return screenshot(options);
        };
        await execute(c.runId, new AbortController().signal);
        const v = await c.view();
        assert.equal(v.runs.at(-1)?.status, "completed", JSON.stringify(v.runs));
        assert.equal(site.received.length - beforeSends, 3);
        assert.deepEqual(
          v.progress[0]?.turns.map((t) => t.status),
          ["verified", "verified", "verified"],
        );
        assert.equal(navigations, 2, "read-only retries survive URL changes during capture");
        assert.equal(v.progress[0]?.thread, v.browser.url.split("?")[0]);
        assert.match(v.browser.url, /\/c\//);
        assert.deepEqual(
          site.received.slice(-3).map((r) => r.text),
          v.progress[0]?.turns.map((t) => t.question),
        );
        assert.equal(v.actions.filter((a) => a.request.type === "scroll").length, 0);
        assert.ok(v.costs[0] && v.costs[0].settledMicros > 0);
        assert.equal(v.costs[0]?.currency, "TEST");
        assert.equal(v.costs[0]?.unknownMicros, 0);
        const before = v.costs;
        await store.initialize();
        assert.deepEqual((await c.view()).costs, before);
        const calls = await runtime.tx(async (tx) =>
          (await tx.list("modelCalls")).filter((call) => call.runId === c.runId),
        );
        assert.equal(calls.length, v.costs[0]?.requests);
        assert.ok(calls.every((call) => call.state === "settled"));
      },
    );
    await t.test("persistently changing observation pauses without a duplicate send", async () => {
      const c = await create();
      const page = pages.pages.get((await c.view()).browser.id)?.page;
      assert.ok(page);
      const screenshot = page.screenshot.bind(page);
      let changes = 0;
      page.screenshot = async (options) => {
        if (page.url().includes("/c/"))
          await page.evaluate(
            (n) => history.replaceState(null, "", `${location.pathname}?unstable=${n}`),
            ++changes,
          );
        return screenshot(options);
      };
      const before = site.received.length;
      await execute(c.runId, new AbortController().signal);
      await until(async () => (await c.view()).lease.state === "idle");
      const v = await c.view();
      assert.equal(v.runs.at(-1)?.status, "suspended");
      assert.equal(site.received.length - before, 1);
      assert.equal(v.runs.at(-1)?.reason, "no_progress");
      assert.match(v.messages.at(-1)?.text ?? "", /页面.*变化/);
      assert.ok(changes >= 3, "observation retries stay within the read deadline");
      assert.equal(page.isClosed(), false);
    });
    for (const mode of ["login", "error"] as const)
      await t.test(`${mode} hands off without resending or leaving the page`, async () => {
        site.setMode(mode);
        const c = await create(),
          before = site.received.length;
        await execute(c.runId, new AbortController().signal);
        await until(async () => (await c.view()).lease.state === (mode === "login" ? "human" : "idle"));
        const v = await c.view();
        assert.equal(v.runs.at(-1)?.status, "suspended");
        assert.equal(v.runs.at(-1)?.reason, mode === "login" ? "handoff" : "no_progress");
        assert.match(v.progress[0]?.warning ?? "", mode === "login" ? /登录/ : /回复错误/);
        assert.equal(site.received.length - before, mode === "login" ? 0 : 1);
        assert.ok(v.browser.url.startsWith(origin));
        assert.ok(v.allowedCommands.includes("message"));
        await c.stop();
        site.setMode("normal");
      });
    await t.test(
      "insufficient model budget yields before provider invocation and keeps current browser",
      async () => {
        const c = await create();
        await createExecution(
          runtime,
          gateway,
          token,
          origin,
          undefined,
          0,
          "/",
        )(c.runId, new AbortController().signal);
        await until(async () => (await c.view()).lease.state === "idle");
        const v = await c.view();
        assert.equal(v.runs.at(-1)?.reason, "budget");
        assert.equal(v.costs[0]?.requests, 0);
        assert.equal(v.costs[0]?.limitMicros, 0);
        assert.equal(v.actions.length, 0);
        assert.match(v.messages.at(-1)?.text ?? "", /模型预算不足/);
        assert.match(v.messages.at(-1)?.text ?? "", /无需操作浏览器/);
        await c.stop();
      },
    );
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
