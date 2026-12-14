import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkbenchStore } from "@pba/persistence/workbench";
import { Runtime } from "@pba/runtime";
import { Client, Connection } from "@temporalio/client";
import { chromium } from "../../../packages/browser/src/workbench.ts";
import { workbenchSite } from "../../../tests/fixtures/sites/workbench.ts";

async function until<T>(read: () => Promise<T>, ready: (v: T) => boolean, label: string, timeout = 35000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const v = await read();
    if (ready(v)) return v;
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

test("R4: real worker SIGKILL recovery and outbox replay (mock provider)", { timeout: 300000 }, async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_recovery_${randomUUID().replaceAll("-", "")}`;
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
  const root = await mkdtemp(`${process.cwd()}/.data/r4-recovery-`);
  const barrier = `${root}/barrier.json`;
  const apiPort = await port(),
    gatewayPort = await port(),
    token = randomUUID();
  const env = {
    ...process.env,
    PBA_WORKSPACE_ID: workspaceId,
    PBA_WORKBENCH_SCHEMA: schema,
    PBA_WORKBENCH_QUEUE: schema,
    PBA_WORKBENCH_API_PORT: String(apiPort),
    PBA_WORKBENCH_GATEWAY_PORT: String(gatewayPort),
    PBA_WORKBENCH_TOKEN: token,
    PBA_MOCK_ORIGIN: origin,
    PBA_WORKBENCH_PROFILES: root,
    PBA_ALLOW_MODEL_CALLS: "false",
    PBA_TEST_BARRIER: barrier,
  };
  const children: ChildProcess[] = [];
  function launch(file: string) {
    const child = spawn(process.execPath, ["--env-file=.env", file], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log = createWriteStream(`.data/test-logs/r4-${children.length}.log`);
    child.stdout?.pipe(log);
    child.stderr?.pipe(log);
    children.push(child);
    return child;
  }
  const gateway = async (path: string, body: unknown) =>
    fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233" });
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? "default" });
  let worker: ChildProcess | undefined;
  let api: ChildProcess | undefined;
  const runIds: string[] = [];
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
    launch("apps/browser-worker/src/workbench/main.ts");
    api = launch("apps/api/src/workbench/main.ts");
    await until(
      async () =>
        fetch(`http://127.0.0.1:${apiPort}/healthz`)
          .then((r) => r.ok)
          .catch(() => false),
      Boolean,
      "api",
    );
    await until(
      async () =>
        fetch(`http://127.0.0.1:${gatewayPort}/healthz`, { headers: { authorization: `Bearer ${token}` } })
          .then((r) => r.ok)
          .catch(() => false),
      Boolean,
      "gateway",
    );
    const profile = await runtime.createProfile(meta(), "recovery fixture");
    const conversation = await runtime.createConversation(meta(), profile, "recovery");
    const view = () => runtime.view(conversation);
    const send = async (goal: string) => {
      const id = await runtime.message(conversation, meta((await view()).conversation.version), goal);
      runIds.push(id);
      return id;
    };
    const complete = (id: string) =>
      until(
        () => view(),
        (v) => v.runs.find((r) => r.id === id)?.status === "completed",
        "completed after recovery",
        90000,
      );
    const startWorker = () => {
      worker = launch("tests/fixtures/workbench-worker.ts");
    };
    async function crashAt(stage: string, type: string, goal: string) {
      if (worker) await kill(worker, "SIGTERM");
      const runId = await send(goal);
      await rm(`${barrier}.hit`, { force: true });
      await writeFile(barrier, JSON.stringify({ stage, type, runId }));
      startWorker();
      await until(() => readFile(`${barrier}.hit`, "utf8").catch(() => ""), Boolean, stage);
      const old = await runtime.getExecution(runId);
      const checkpointBefore = await runtime.recovery.checkpoint(runId);
      const before = await runtime.tx(async (tx) =>
        (await tx.list("actions")).filter((a) => a.runId === runId),
      );
      assert.ok(worker);
      await kill(worker);
      await rm(barrier);
      startWorker();
      const result = await complete(runId);
      assert.ok((await runtime.getExecution(runId)).run.epoch > old.run.epoch);
      assert.equal(
        (
          await gateway("/action", {
            runId,
            epoch: old.run.epoch,
            toolCallId: "late",
            action: { type: "navigate", url: `${origin}/late` },
          })
        ).status,
        409,
      );
      assert.equal(
        site.visits.some((v) => v.url === "/late"),
        false,
      );
      const actions = result.actions.filter((a) => a.runId === runId);
      assert.equal(actions.filter((a) => a.request.type === "fill").length, 1);
      if (stage === "after_checkpoint") {
        const last = checkpointBefore.at(-1) as { role: string; content: { type: string; id: string }[] };
        assert.equal(last.role, "assistant");
        const call = last.content.find((c) => c.type === "toolCall");
        assert.ok(call);
        assert.equal(actions.find((a) => a.request.type === "fill")?.toolCallId, call.id);
      }
      if (stage === "before_complete")
        assert.deepEqual(
          await runtime.recovery.checkpoint(runId),
          checkpointBefore,
          "no new model turn after a saved final answer",
        );
      for (const oldAction of before) {
        const saved = actions.find((a) => a.id === oldAction.id);
        assert.ok(saved);
        assert.equal(saved.toolCallId, oldAction.toolCallId);
      }
      assert.match(result.messages.at(-1)?.text ?? "", /Durable/);
      return runId;
    }
    await scenario("kill before tool checkpoint: no effect exists to replay", async () => {
      await crashAt("before_checkpoint", "fill", "模拟登录，填写草稿 DurableBefore");
    });
    const initialVisits = site.visits.filter((v) => v.url === "/login").length;
    await scenario(
      "kill after tool checkpoint, before action insert: execute original toolCallId",
      async () => {
        await crashAt("after_checkpoint", "fill", "填写草稿 DurablePrepared");
      },
    );
    await scenario("kill after receipt, before Pi checkpoint: pair saved result, never refill", async () => {
      await crashAt("after_receipt", "fill", "填写草稿 DurableReceipt");
    });
    await scenario("kill after final answer checkpoint: finish without new browser actions", async () => {
      await crashAt("before_complete", "*", "填写草稿 DurableFinal");
      assert.equal(site.visits.filter((v) => v.url === "/login").length, initialVisits, "DOM never reloaded");
      assert.match((await view()).messages.at(-1)?.text ?? "", /登录态有效/);
    });
    await scenario("kill while navigation is dispatched: drain the live gateway before retry", async () => {
      const runId = await send("恢复慢导航");
      await until(async () => site.visits.some((v) => v.url === "/slow"), Boolean, "navigation reached site");
      const action = (await view()).actions.find((a) => a.runId === runId);
      assert.equal(action?.phase, "dispatching");
      assert.ok(worker);
      await kill(worker);
      site.releaseSlow();
      startWorker();
      const result = await complete(runId);
      assert.equal(site.visits.filter((v) => v.url === "/slow").length, 1);
      assert.equal(result.actions.filter((a) => a.runId === runId).length, 1);
      assert.equal(result.actions.find((a) => a.id === action?.id)?.outcome, "succeeded");
    });
    await scenario("approved POST receipt survives SIGKILL without resubmitting", async () => {
      assert.ok(worker);
      await kill(worker, "SIGTERM");
      if (process.env.PBA_DESKTOP_BRIDGE_FILE) {
        const bridge = JSON.parse(await readFile(process.env.PBA_DESKTOP_BRIDGE_FILE, "utf8")) as {
          cdpUrl: string;
        };
        const browser = await chromium.connectOverCDP(bridge.cdpUrl);
        try {
          let found = false;
          for (const page of browser.contexts().flatMap((c) => c.pages())) {
            if (
              !page.url().startsWith(process.env.PBA_DESKTOP_UI_URL ?? "missing") ||
              !(await page.evaluate(() => Boolean(window.desktopBrowser)))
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
              { sessionId: v.browser.id, profileId: v.profile.id },
            );
            found = true;
            break;
          }
          assert.ok(found);
        } finally {
          await browser.close();
        }
      }
      const runId = await send("权限测试 发布内容");
      await rm(`${barrier}.hit`, { force: true });
      await writeFile(barrier, JSON.stringify({ stage: "after_receipt", type: "click", runId }));
      startWorker();
      const approval = await until(
        () => view(),
        (v) => v.runs.at(-1)?.reason === "approval",
        "approval",
      );
      const p = approval.approvals.find((p) => p.status === "pending");
      assert.ok(p);
      await runtime.permissions.decide(p.id, meta(approval.conversation.version), p.digest, "approved");
      await until(() => readFile(`${barrier}.hit`, "utf8").catch(() => ""), Boolean, "POST receipt boundary");
      assert.equal(site.effects["0"], 1);
      assert.ok(worker);
      await kill(worker);
      await rm(barrier);
      startWorker();
      const result = await complete(runId);
      assert.equal(site.effects["0"], 1);
      assert.equal(result.actions.filter((a) => a.runId === runId && a.request.type === "click").length, 1);
      assert.equal(result.actions.find((a) => a.id === p.actionId)?.outcome, "succeeded");
      assert.match(result.messages.at(-1)?.text ?? "", /click_delivered/);
    });
    await scenario("API restart redelivers completed outbox without a second workflow", async () => {
      const id = runIds.at(-1);
      assert.ok(id);
      assert.ok(api);
      const handle = client.workflow.getHandle(`${schema}/${id}`);
      await until(
        () => handle.describe(),
        (d) => d.status.name === "COMPLETED",
        "workflow finished",
      );
      const first = await handle.describe();
      await kill(api);
      await runtime.tx(async (tx) => {
        const row = await tx.get("outbox", id);
        assert.ok(row);
        row.delivered = false;
        await tx.put("outbox", row);
      });
      const messages = (await view()).messages.length;
      api = launch("apps/api/src/workbench/main.ts");
      await until(
        () => runtime.pending(),
        (rows) => !rows.some((o) => o.runId === id),
        "outbox redelivery",
      );
      assert.equal((await handle.describe()).runId, first.runId);
      assert.equal((await view()).messages.length, messages);
    });
    await scenario("recovery fences a frozen old worker; its late output cannot act", async () => {
      assert.ok(worker);
      await kill(worker, "SIGTERM");
      const runId = await send("填写草稿 DurableFrozen");
      await rm(`${barrier}.hit`, { force: true });
      await writeFile(barrier, JSON.stringify({ stage: "after_checkpoint", type: "fill", runId }));
      startWorker();
      await until(() => readFile(`${barrier}.hit`, "utf8").catch(() => ""), Boolean, "frozen barrier");
      assert.ok(worker);
      const oldWorker = worker;
      oldWorker.kill("SIGSTOP");
      await rm(barrier);
      startWorker();
      let result: Awaited<ReturnType<typeof complete>>;
      try {
        result = await complete(runId);
      } catch (error) {
        const diagnostic = await client.workflow.getHandle(`${schema}/${runId}`).describe();
        console.error(
          JSON.stringify({
            pendingActivities: diagnostic.raw.pendingActivities,
            pendingWorkflowTask: diagnostic.raw.pendingWorkflowTask,
          }),
        );
        throw error;
      }
      oldWorker.kill("SIGCONT");
      await kill(oldWorker);
      assert.equal(result.actions.filter((a) => a.runId === runId && a.request.type === "fill").length, 1);
    });
    await scenario("worker database connections can disappear without losing the conversation", async () => {
      const runId = await send("保持运行");
      await until(
        () => runtime.recovery.checkpoint(runId),
        (rows) => rows.length > 0,
        "waiting model",
      );
      assert.ok(worker?.pid);
      const disconnected = await store.pool.query<{ disconnected: boolean }>(
        "SELECT pg_terminate_backend(pid) AS disconnected FROM pg_stat_activity WHERE application_name=$1 AND pid<>pg_backend_pid()",
        [`workbench/${schema}/${worker.pid}`],
      );
      assert.ok(disconnected.rows.some((r) => r.disconnected));
      await delay(500);
      assert.equal((await view()).runs.at(-1)?.status, "running");
      const next = await send("读取草稿");
      assert.equal(next, runId);
      const result = await complete(runId);
      assert.match(result.messages.at(-1)?.text ?? "", /DurableFrozen.*登录态有效/);
    });
    await scenario("orphan mutation dispatch is unknown and never retried automatically", async () => {
      assert.ok(worker);
      await kill(worker, "SIGTERM");
      const runId = await send("controlled recovery");
      await runtime.delivered(runId);
      const e = await runtime.start(runId);
      assert.ok(e);
      const action = await runtime.prepareAction(runId, e.run.epoch, "orphan", {
        type: "click",
        target: {
          observationId: randomUUID(),
          documentId: randomUUID(),
          frameId: randomUUID(),
          elementId: "submit",
        },
      });
      await runtime.tx(async (tx) => {
        action.phase = "dispatching";
        await tx.put("actions", action);
      });
      assert.equal((await gateway("/recover", { runId, epoch: e.run.epoch })).status, 200);
      const result = await view();
      assert.equal(result.runs.at(-1)?.reason, "uncertain_action");
      assert.equal(result.actions.find((a) => a.id === action.id)?.outcome, "unknown");
      assert.equal(result.lease.state, "quarantined");
      assert.equal(
        site.visits.some((v) => v.url === "/never-replay"),
        false,
      );
    });
  } finally {
    site.releaseSlow();
    for (const child of children.reverse()) {
      child.kill("SIGCONT");
      await kill(child, "SIGTERM");
    }
    for (const id of runIds)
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
