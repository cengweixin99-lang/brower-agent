import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { claimLocalOwner } from "../apps/browser-worker/src/workbench/ownership.ts";
import { WorkspacePages } from "../apps/browser-worker/src/workbench/pages.ts";
import { gatewayServer } from "../apps/browser-worker/src/workbench/server.ts";
import { GatewayFence } from "../apps/desktop/src/workbench-fence.ts";
import { createExecution } from "../apps/worker/src/workbench/activity.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";
import { workbenchSite } from "./fixtures/sites/workbench.ts";

test("native control fence rejects another live owner and stale bridge requests", () => {
  const fence = new GatewayFence();
  const first = randomUUID(),
    second = randomUUID();
  fence.attach(first, process.pid);
  fence.check(first);
  assert.throws(() => fence.attach(second, process.pid), /has not exited/);
  assert.throws(() => fence.check(second), /Stale gateway/);
  assert.throws(() => fence.check(undefined), /Stale gateway/);
  fence.attach(first, process.pid);
  assert.throws(() => fence.attach(second, -1), /Invalid gateway/);
});

test("local ownership record forbids replacing a still-live process", async () => {
  await mkdir(".data", { recursive: true });
  const root = await mkdtemp(`${process.cwd()}/.data/owner-test-`);
  try {
    await claimLocalOwner(root, randomUUID());
    await assert.rejects(claimLocalOwner(root, randomUUID()), /has not exited/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("gateway accepts health checks while startup session restoration is waiting", async (t) => {
  let release!: () => void;
  const restoring = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  // Hold the first read exactly where a large desktop workspace would delay startup.
  const runtime = new Runtime(
    {
      transaction: async () => {
        throw new Error("unused store");
      },
    },
    randomUUID(),
    randomUUID,
  );
  t.mock.method(runtime.recovery, "sessions", async () => {
    started = true;
    await restoring;
    return [];
  });
  const pages = new WorkspacePages(".data", [], []);
  t.mock.method(pages, "connect", async () => {});
  t.mock.method(pages, "persist", async () => {});
  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  try {
    const response = await server.inject({
      method: "GET",
      url: "/healthz",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.statusCode, 200);
    assert.ok(started);
  } finally {
    release();
    await server.close();
  }
});

test("headless browser replacement recovers URL and Profile but never claims its DOM survived", {
  timeout: 45000,
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_reconnect_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const site = workbenchSite();
  await new Promise<void>((r) => site.server.listen(0, "127.0.0.1", r));
  const address = site.server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(`${process.cwd()}/.data/headless-reconnect-`);
  const pages = new WorkspacePages(root, [origin], [origin]);
  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  const url = await server.listen({ host: "127.0.0.1", port: 0 });
  const execute = createExecution(runtime, url, token, origin);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  try {
    const profile = await runtime.createProfile(meta(), "persisted login");
    const login = await runtime.createConversation(meta(), profile, "login setup");
    const loginRun = await runtime.message(
      login,
      meta((await runtime.view(login)).conversation.version),
      "模拟登录",
    );
    await execute(loginRun, new AbortController().signal);
    const conversation = await runtime.createConversation(meta(), profile, "headless");
    const view = () => runtime.view(conversation);
    const send = async (text: string) => {
      const runId = await runtime.message(conversation, meta((await view()).conversation.version), text);
      await execute(runId, new AbortController().signal);
      return runId;
    };
    await send("填写草稿 BeforeCrash");
    assert.match((await view()).messages.at(-1)?.text ?? "", /BeforeCrash.*登录态有效/);
    // Avoid reloading the login fixture (which would mint a fresh cookie).
    const loginPage = pages.pages.get((await runtime.view(login)).browser.id)?.page;
    assert.ok(loginPage);
    await loginPage.goto(`${origin}/editor`);
    const loginSession = (await runtime.view(login)).browser;
    assert.ok(loginSession.instanceId);
    await runtime.recovery.page(loginSession.id, loginSession.instanceId, `${origin}/editor`, "工作区演示");
    const loginVisits = site.visits.filter((v) => v.url === "/login").length;
    const old = await view();
    const context = pages.profiles.get(profile);
    assert.ok(context);
    await context.close();
    let recreated = await view();
    for (let i = 0; i < 100 && recreated.browser.recovery !== "recreated"; i++) {
      await delay(100);
      recreated = await view();
    }
    assert.equal(recreated.browser.recovery, "recreated");
    assert.notEqual(recreated.browser.instanceId, old.browser.instanceId);
    assert.equal(recreated.browser.url, old.browser.url);
    assert.match(recreated.browser.notice ?? "", /未保存.*已丢失/);
    await send("读取草稿");
    const result = await view();
    assert.equal(result.runs.at(-1)?.status, "completed");
    assert.match(result.messages.at(-1)?.text ?? "", /登录态有效/);
    assert.doesNotMatch(result.messages.at(-1)?.text ?? "", /BeforeCrash/);
    assert.equal(result.actions.filter((a) => a.request.type === "fill").length, 1);
    assert.equal(
      site.visits.filter((v) => v.url === "/login").length,
      loginVisits,
      "recovery did not log in again",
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
