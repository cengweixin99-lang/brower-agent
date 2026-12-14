import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkbenchStore } from "@pba/persistence/workbench";
import { Runtime } from "@pba/runtime";
import { Client, Connection } from "@temporalio/client";
import { type Browser, chromium, type Page } from "../../../packages/browser/src/workbench.ts";
import { workbenchSite } from "../../../tests/fixtures/sites/workbench.ts";

async function until<T>(read: () => Promise<T>, ready: (v: T) => boolean, label: string, timeout = 35000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (ready(value)) return value;
    await delay(100);
  }
  throw new Error(`Timeout: ${label}`);
}
async function port() {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const a = s.address();
  assert.ok(a && typeof a !== "string");
  await new Promise<void>((r) => s.close(() => r()));
  return a.port;
}
async function kill(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL") {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  child.kill(signal);
  const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
  await exited;
  clearTimeout(timer);
}
const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });

test("R4: gateway and desktop process crashes, isolated profiles, original action receipts", {
  timeout: 240000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_reconnect_${randomUUID().replaceAll("-", "")}`;
  const workspaceId = randomUUID();
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, workspaceId, randomUUID);
  const site = workbenchSite();
  await new Promise<void>((r) => site.server.listen(0, "127.0.0.1", r));
  const address = site.server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  await mkdir(".data/test-logs", { recursive: true });
  const root = await mkdtemp(`${process.cwd()}/.data/r4-browser-`);
  const barrier = `${root}/barrier.json`;
  const apiPort = await port(),
    gatewayPort = await port(),
    token = randomUUID();
  const uiPort = await port();
  const uiOrigin = `http://127.0.0.1:${uiPort}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PBA_WORKSPACE_ID: workspaceId,
    PBA_WORKBENCH_SCHEMA: schema,
    PBA_WORKBENCH_QUEUE: schema,
    PBA_WORKBENCH_API_PORT: String(apiPort),
    PBA_WORKBENCH_GATEWAY_PORT: String(gatewayPort),
    PBA_WORKBENCH_TOKEN: token,
    PBA_MOCK_ORIGIN: origin,
    PBA_WORKBENCH_PROFILES: `${root}/profiles`,
    PBA_ALLOW_MODEL_CALLS: "false",
    PBA_TEST_BARRIER: barrier,
    PBA_PROJECT_ROOT: root,
    PBA_DESKTOP_BRIDGE_FILE: `${root}/.data/desktop-bridge.json`,
    PBA_DESKTOP_UI_URL: uiOrigin,
    PBA_DESKTOP_HOME_URL: origin,
    PBA_DESKTOP_CDP_PORT: String(await port()),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const children: ChildProcess[] = [];
  function launch(file: string, electron = false) {
    const child = spawn(
      electron ? (createRequire(import.meta.url)("electron") as string) : process.execPath,
      electron ? [file] : ["--env-file=.env", file],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const log = createWriteStream(`.data/test-logs/r4-browser-${children.length}.log`);
    child.stdout?.pipe(log);
    child.stderr?.pipe(log);
    children.push(child);
    return child;
  }
  const gateway = (path: string, body: unknown) =>
    fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233" });
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? "default" });
  const runIds: string[] = [];
  let desktop: ChildProcess, browser: Browser | undefined, gatewayProcess: ChildProcess;
  async function startDesktop() {
    desktop = launch(".data/desktop/main.js", true);
    const bridge = await until(
      async () =>
        readFile(env.PBA_DESKTOP_BRIDGE_FILE ?? "", "utf8")
          .then((s) => JSON.parse(s) as { pid: number; cdpUrl: string })
          .catch(() => null),
      (b) => b?.pid === desktop.pid,
      "desktop bridge",
    );
    assert.ok(bridge);
    browser = await chromium.connectOverCDP(bridge.cdpUrl);
  }
  async function startGateway() {
    gatewayProcess = launch("tests/fixtures/workbench-gateway.ts");
    await until(
      async () =>
        fetch(`http://127.0.0.1:${gatewayPort}/healthz`, { headers: { authorization: `Bearer ${token}` } })
          .then((r) => r.ok)
          .catch(() => false),
      Boolean,
      "gateway",
    );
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
    const web = spawn(
      process.execPath,
      ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", String(uiPort), "--strictPort"],
      {
        cwd: `${process.cwd()}/apps/web`,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    children.push(web);
    const webLog = createWriteStream(".data/test-logs/r4-browser-web.log");
    web.stdout?.pipe(webLog);
    web.stderr?.pipe(webLog);
    await until(
      async () =>
        fetch(uiOrigin)
          .then((r) => r.ok)
          .catch(() => false),
      Boolean,
      "workbench UI",
    );
    await startDesktop();
    await startGateway();
    launch("apps/api/src/workbench/main.ts");
    launch("apps/worker/src/workbench/main.ts");
    const profile = await runtime.createProfile(meta(), "crash fixture");
    const conversation = await runtime.createConversation(meta(), profile, "crash recovery");
    let other: string;
    const view = () => runtime.view(conversation);
    async function send(goal: string, id = conversation) {
      const runId = await runtime.message(id, meta((await runtime.view(id)).conversation.version), goal);
      runIds.push(runId);
      return runId;
    }
    const complete = (runId: string, id = conversation) =>
      until(
        () => runtime.view(id),
        (v) => v.runs.find((r) => r.id === runId)?.status === "completed",
        "completion",
        90000,
      );
    const control = async (type: "resume" | "handoff" | "stop") => {
      const v = await view();
      const run = v.runs.at(-1);
      assert.ok(run);
      await runtime.control(run.id, meta(v.conversation.version), type);
    };
    async function show() {
      assert.ok(browser);
      let ui: Page | undefined;
      for (const page of browser.contexts().flatMap((c) => c.pages()))
        if (
          page.url().startsWith(uiOrigin) &&
          (await page.evaluate(() => Boolean(window.desktopBrowser)).catch(() => false))
        ) {
          ui = page;
          break;
        }
      assert.ok(ui);
      await ui.goto(`${uiOrigin}/workbench#${conversation}`);
      await ui.reload();
      await ui.locator(`[data-conversation-id="${conversation}"]`).waitFor();
      await until(
        () => ui.evaluate(() => window.desktopBrowser?.state()),
        (state) => Boolean(state?.tabs.length),
        "native workspace shown",
      );
      return ui;
    }
    await scenario("prepare distinct DOMs with shared authenticated Profile", async () => {
      const a = await complete(await send("模拟登录，填写草稿 Retained"));
      assert.match(a.messages.at(-1)?.text ?? "", /Retained.*登录态有效/);
      const background = browser
        ?.contexts()
        .flatMap((context) => context.pages())
        .find((page) => page.url() === `${origin}/login`);
      assert.ok(background);
      // Never-selected native views must still have a laid-out document.
      // Zero-width blocks would otherwise disappear from DOM observations.
      assert.ok(
        await background.evaluate(
          () => innerWidth > 0 && (document.querySelector("p")?.getBoundingClientRect().width ?? 0) > 0,
        ),
      );
      // The fixture renders authentication only when serving the document.
      // A tab loaded before login retains its old text even with shared cookies.
      // Create B after login so its first request tests actual cookie sharing,
      // without reloading A and destroying the draft needed for crash recovery.
      const visitsBefore = site.visits.length;
      other = await runtime.createConversation(meta(), profile, "separate workspace");
      const b = await complete(await send("填写草稿 Independent", other), other);
      assert.ok(site.visits.slice(visitsBefore).some((visit) => visit.authenticated));
      assert.notEqual(b.browser.instanceId, a.browser.instanceId);
      assert.match(b.messages.at(-1)?.text ?? "", /Independent.*登录态有效/);
      await show();
    });
    await scenario(
      "SIGKILL gateway retains both live DOMs; explicit resume and steering still work",
      async () => {
        const runId = await send("保持运行");
        await until(
          () => runtime.recovery.checkpoint(runId),
          (rows) => rows.length > 0,
          "waiting mock",
        );
        const before = await view();
        await kill(gatewayProcess);
        await startGateway();
        const restored = await until(view, (v) => v.browser.recovery === "retained", "retained reconnection");
        assert.equal(restored.browser.instanceId, before.browser.instanceId);
        assert.equal(restored.runs.at(-1)?.status, "suspended");
        assert.ok(restored.allowedCommands.includes("resume"));
        assert.equal(
          (
            await gateway("/action", {
              runId,
              epoch: before.runs.at(-1)?.epoch,
              toolCallId: "late",
              action: { type: "navigate", url: `${origin}/never` },
            })
          ).status,
          409,
        );
        await send("读取草稿");
        await control("resume");
        assert.match((await complete(runId)).messages.at(-1)?.text ?? "", /Retained.*登录态有效/);
        assert.match(
          (await complete(await send("读取草稿", other), other)).messages.at(-1)?.text ?? "",
          /Independent/,
        );
      },
    );
    for (const stage of ["after_effect", "after_settlement"] as const)
      await scenario(`gateway SIGKILL ${stage}: original approved POST is never repeated`, async () => {
        await show();
        await rm(`${barrier}.hit`, { force: true });
        await writeFile(barrier, JSON.stringify({ stage }));
        const runId = await send("权限测试 发布内容");
        const waiting = await until(view, (v) => v.runs.at(-1)?.reason === "approval", "approval");
        const approval = waiting.approvals.find((p) => p.status === "pending");
        assert.ok(approval);
        const count = site.effects["0"] ?? 0;
        await runtime.permissions.decide(
          approval.id,
          meta(waiting.conversation.version),
          approval.digest,
          "approved",
        );
        await until(() => readFile(`${barrier}.hit`, "utf8").catch(() => ""), Boolean, stage);
        assert.equal(site.effects["0"], count + 1);
        await kill(gatewayProcess);
        await rm(barrier);
        await startGateway();
        await until(
          view,
          (v) => v.runs.at(-1)?.status === "suspended" && v.browser.state === "open",
          "park after crash",
        );
        if (stage === "after_effect") {
          const unknown = await view();
          assert.equal(unknown.runs.at(-1)?.reason, "uncertain_action");
          assert.equal(unknown.actions.find((a) => a.id === approval.actionId)?.outcome, "unknown");
          assert.equal(unknown.allowedCommands.includes("resume"), false);
          await control("handoff");
          await until(view, (v) => v.lease.state === "human", "human inspection");
          await runtime.permissions.resolve(
            approval.actionId,
            meta((await view()).conversation.version),
            "occurred",
            "Local server accepted one POST",
          );
          await until(view, (v) => v.allowedCommands.includes("resume"), "verified receipt");
        } else
          assert.equal((await view()).actions.find((a) => a.id === approval.actionId)?.outcome, "succeeded");
        await control("resume");
        const result = await complete(runId);
        assert.equal(site.effects["0"], count + 1);
        assert.equal(result.actions.filter((a) => a.runId === runId && a.request.type === "click").length, 1);
        const original = result.actions.find((a) => a.id === approval.actionId);
        assert.ok(original);
        assert.equal(original.replyPending, false);
        const checkpoint = await runtime.recovery.checkpoint(runId);
        assert.ok(
          checkpoint.some(
            (m) =>
              m &&
              typeof m === "object" &&
              "toolCallId" in m &&
              m.toolCallId === original.toolCallId &&
              "role" in m &&
              m.role === "toolResult",
          ),
        );
      });
    await scenario(
      "full desktop SIGKILL recreates pages, retains login, and exposes lost DOM state",
      async () => {
        await complete(await send("填写草稿 LostOnCrash"));
        const id = await send("保持运行");
        await until(
          () => runtime.recovery.checkpoint(id),
          (rows) => rows.length > 0,
          "waiting model",
        );
        const previous = await view();
        // Native Profile flush runs at least once before this deliberate crash.
        await delay(1500);
        await kill(desktop);
        const disconnected = await until(view, (v) => v.browser.state === "lost", "browser disconnect");
        assert.equal(disconnected.browser.recovery, "reconnecting");
        assert.equal(disconnected.allowedCommands.includes("resume"), false);
        await send("读取草稿"); // Remains recorded while browser is unavailable.
        await startDesktop();
        const recreated = await until(
          view,
          (v) => v.browser.recovery === "recreated" && v.browser.state === "open",
          "browser recreated",
        );
        assert.notEqual(recreated.browser.instanceId, previous.browser.instanceId);
        assert.equal(recreated.browser.url, previous.browser.url);
        assert.match(recreated.browser.notice ?? "", /未保存.*已丢失/);
        assert.equal(recreated.runs.at(-1)?.status, "suspended");
        const ui = await show();
        await ui.locator('[data-browser-recovery="recreated"]').waitFor();
        assert.match(
          (await ui.locator('[data-browser-recovery="recreated"]').textContent()) ?? "",
          /未保存.*已丢失/,
        );
        await control("resume");
        const result = await complete(id);
        assert.match(result.messages.at(-1)?.text ?? "", /登录态有效/);
        assert.doesNotMatch(result.messages.at(-1)?.text ?? "", /LostOnCrash/);
        assert.equal(site.effects["0"], 2);
        const b = await runtime.view(other);
        assert.equal(b.browser.recovery, "recreated");
        assert.notEqual(b.browser.instanceId, result.browser.instanceId);
      },
    );
    await scenario(
      "renderer crash keeps app and Profile alive; next conversation turn remains usable",
      async () => {
        assert.ok(browser);
        const page = browser
          .contexts()
          .flatMap((c) => c.pages())
          .find((p) => p.url() === `${origin}/permissions`);
        assert.ok(page);
        const before = (await view()).browser.instanceId;
        const cdp = await page.context().newCDPSession(page);
        void cdp.send("Page.crash").catch(() => {});
        await until(
          view,
          (v) => v.browser.instanceId !== before && v.browser.state === "open",
          "renderer restored",
        );
        const result = await complete(await send("读取草稿"));
        assert.match(result.messages.at(-1)?.text ?? "", /登录态有效/);
        assert.equal(desktop.exitCode, null);
      },
    );
    await scenario(
      "frozen gateway cannot be replaced after its database ownership lock is lost",
      async () => {
        const owner = gatewayProcess;
        assert.ok(owner.pid);
        owner.kill("SIGSTOP");
        try {
          await store.pool.query(
            "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name=$1 AND pid<>pg_backend_pid()",
            [`workbench/${schema}/${owner.pid}`],
          );
          const replacement = launch("tests/fixtures/workbench-gateway.ts");
          const code = await new Promise<number | null>((r) => replacement.once("exit", r));
          assert.notEqual(code, 0);
        } finally {
          owner.kill("SIGCONT");
        }
        await until(
          async () => owner.exitCode,
          (code) => code !== null,
          "owner exits after losing DB lock",
        );
        await startGateway();
        await until(view, (v) => v.browser.recovery === "retained", "retained after fencing");
      },
    );
  } finally {
    await browser?.close().catch(() => {});
    for (const child of children.reverse()) {
      child.kill("SIGCONT");
      await kill(child, "SIGTERM");
    }
    for (const id of new Set(runIds))
      await client.workflow
        .getHandle(`${schema}/${id}`)
        .terminate("test cleanup")
        .catch(() => {});
    await connection.close();
    site.server.closeAllConnections();
    await new Promise<void>((r) => site.server.close(() => r()));
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
