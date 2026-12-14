import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "../packages/browser/src/workbench.ts";
import type { ConversationView, Run, RunControl } from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";
import { transition } from "../packages/runtime/src/domain/state.ts";
import { workbenchSite } from "./fixtures/sites/workbench.ts";

async function freePort() {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const a = s.address();
  assert.ok(a && typeof a !== "string");
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return a.port;
}
async function until<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  label: string,
  timeout = 30000,
): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (ready(value)) return value;
    await delay(100);
  }
  throw new Error(`Timeout: ${label}`);
}
const meta = (version = 0) => ({ commandId: randomUUID(), expectedVersion: version });
test("R0: terminal states do not reopen", () => {
  const run = { status: "completed" } as Run;
  assert.throws(() => transition(run, "running"), /invalid_transition/);
});
test("R0/R1/R2: isolated workspaces, continuous Pi execution and control transfer", {
  timeout: 240000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_test_${randomUUID().replaceAll("-", "")}`;
  const workspaceId = randomUUID();
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, workspaceId, randomUUID);
  const { server: fixture, visits, effects, releaseSlow, tamper } = workbenchSite();
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const address = fixture.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  await mkdir(".data/test-logs", { recursive: true });
  const directory = await mkdtemp(`${process.cwd()}/.data/workbench-test-`);
  const apiPort = await freePort();
  const gatewayPort = await freePort();
  const token = randomUUID();
  const base = `http://127.0.0.1:${apiPort}`;
  const env = {
    ...process.env,
    PBA_WORKSPACE_ID: workspaceId,
    PBA_WORKBENCH_SCHEMA: schema,
    PBA_WORKBENCH_QUEUE: schema,
    PBA_WORKBENCH_API_PORT: String(apiPort),
    PBA_WORKBENCH_GATEWAY_PORT: String(gatewayPort),
    PBA_WORKBENCH_TOKEN: token,
    PBA_MOCK_ORIGIN: origin,
    PBA_WORKBENCH_PROFILES: directory,
    PBA_ALLOW_MODEL_CALLS: "false",
  };
  const children: ChildProcess[] = [];
  function launch(app: string) {
    const child = spawn(process.execPath, ["--env-file=.env", `apps/${app}/src/workbench/main.ts`], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log = createWriteStream(`.data/test-logs/workbench-${app}.log`);
    child.stdout?.pipe(log);
    child.stderr?.pipe(log);
    children.push(child);
    return child;
  }
  async function request<T>(path: string, body?: unknown): Promise<T> {
    const response = await fetch(
      `${base}${path}`,
      body === undefined
        ? {}
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
    assert.equal(response.status, 200, `${path}: ${response.status === 200 ? "" : await response.text()}`);
    return (await response.json()) as T;
  }
  const view = (id: string) => request<ConversationView>(`/conversations/${id}`);
  const newConversation = async (profileId: string) =>
    (await request<{ id: string }>("/conversations", { ...meta(), profileId, title: "测试对话" })).id;
  async function send(id: string, text: string) {
    const current = await view(id);
    return request<{ id: string }>(`/conversations/${id}/messages`, {
      ...meta(current.conversation.version),
      text,
    });
  }
  async function done(id: string, runId: string) {
    return until(
      () => view(id),
      (v) =>
        v.runs.some(
          (r) => r.id === runId && ["completed", "failed", "stopped", "suspended"].includes(r.status),
        ),
      `run ${runId}`,
    );
  }
  async function control(id: string, runId: string, type: RunControl) {
    return request(`/runs/${runId}/commands`, { ...meta((await view(id)).conversation.version), type });
  }
  async function running(id: string, runId: string) {
    return until(
      () => view(id),
      (v) => v.runs.some((r) => r.id === runId && r.status === "running"),
      "running",
    );
  }
  const gateway = (path: string, body: unknown) =>
    fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  async function scenario(name: string, work: () => Promise<void>) {
    let failure: unknown;
    await t.test(name, async () => {
      try {
        await work();
      } catch (error) {
        failure = error;
        throw error;
      }
    });
    if (failure) throw failure; // Stop dependent cases; still run the fixture cleanup.
  }
  try {
    await scenario("transactional commands, ownership, versions, rollback and schema guards", async () => {
      assert.throws(() => new WorkbenchStore(process.env.DATABASE_URL ?? "", "public"));
      const command = meta();
      const profile = await runtime.createProfile(command, "Profile");
      assert.equal(await runtime.createProfile(command, "Profile"), profile);
      await assert.rejects(runtime.createProfile(command, "different"), /command_conflict/);
      const other = new Runtime(store, randomUUID(), randomUUID);
      await assert.rejects(other.createConversation(meta(), profile, "foreign"), /profiles_not_found/);
      const c = await runtime.createConversation(meta(), profile, "conflict");
      const snapshot = await runtime.view(c);
      const results = await Promise.allSettled([
        runtime.message(c, meta(snapshot.conversation.version), "one"),
        runtime.message(c, meta(snapshot.conversation.version), "two"),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal((await runtime.view(c)).messages.length, 1);
      const run = (await runtime.view(c)).runs[0];
      assert.ok(run);
      const e = await runtime.start(run.id);
      assert.ok(e);
      await assert.rejects(runtime.assertCurrent(run.id, e.run.epoch + 1), /execution_revoked/);
      await runtime.stop(run.id, meta((await runtime.view(c)).conversation.version));
      await assert.rejects(runtime.assertCurrent(run.id, e.run.epoch), /execution_revoked/);
      const afterStop = await runtime.message(
        c,
        meta((await runtime.view(c)).conversation.version),
        "new requirement during stop",
      );
      assert.notEqual(afterStop, run.id);
      assert.equal((await runtime.getExecution(afterStop)).run.status, "queued");
      await runtime.stop(afterStop, meta((await runtime.view(c)).conversation.version));
      assert.equal(
        (await runtime.getExecution(run.id)).lease.runId,
        run.id,
        "stopping queued work cannot steal another executor's lease",
      );
      await runtime.reconcileControls(async () => {});
      assert.equal((await runtime.view(c)).allowedCommands.includes("message"), true);
      // Do not dispatch this pure domain test run.
      await runtime.delivered(run.id);
      await runtime.delivered(afterStop);
    });
    launch("browser-worker");
    launch("api");
    let worker = launch("worker");
    await until(
      () =>
        fetch(`${base}/healthz`)
          .then((r) => r.ok)
          .catch(() => false),
      Boolean,
      "API startup",
    );
    await until(
      () =>
        fetch(`http://127.0.0.1:${gatewayPort}/healthz`, { headers: { authorization: `Bearer ${token}` } })
          .then((r) => r.ok)
          .catch(() => false),
      Boolean,
      "gateway startup",
    );
    const profile = (await request<{ id: string }>("/profiles", { ...meta(), name: "共享身份" })).id;
    const a = await newConversation(profile);
    const b = await newConversation(profile);
    const aInitial = await view(a);
    const bInitial = await view(b);
    assert.notEqual(aInitial.browser.id, bInitial.browser.id);
    assert.equal(aInitial.profile.id, bInitial.profile.id);
    await scenario("native Pi fills and extracts; completed Run retains the page", async () => {
      const run = await send(a, "模拟登录，填写草稿 Alpha");
      const result = await done(a, run.id);
      assert.equal(result.runs.at(-1)?.status, "completed", JSON.stringify(result.runs));
      assert.match(result.messages.at(-1)?.text ?? "", /Alpha/);
      assert.equal(result.browser.url, `${origin}/login`);
      const rows = await store.pool.query("SELECT data FROM checkpoints WHERE id=$1", [run.id]);
      assert.ok(rows.rows[0]?.data.messages.some((m: { role: string }) => m.role === "toolResult"));
    });
    await scenario("conversation B shares login but owns a separate page and draft", async () => {
      const run = await send(b, "填写草稿 Beta");
      const result = await done(b, run.id);
      assert.equal(result.runs.at(-1)?.status, "completed", JSON.stringify(result.runs));
      assert.match(result.messages.at(-1)?.text ?? "", /Beta/);
      assert.match(result.messages.at(-1)?.text ?? "", /登录态有效/);
      assert.equal(result.browser.url, `${origin}/editor`);
      assert.ok(visits.some((v) => v.url === "/editor" && v.authenticated));
    });
    await scenario("return to each conversation preserves distinct DOM without navigation", async () => {
      const before = visits.filter((v) => ["/login", "/editor"].includes(v.url)).length;
      for (const [id, expected] of [
        [a, "Alpha"],
        [b, "Beta"],
      ] as const) {
        const run = await send(id, "读取草稿");
        const result = await done(id, run.id);
        assert.match(result.messages.at(-1)?.text ?? "", new RegExp(expected));
      }
      assert.equal(
        visits.filter((v) => ["/login", "/editor"].includes(v.url)).length,
        before,
        "reads do not reload or recreate page",
      );
    });
    await scenario(
      "new conversation reuses identity but starts with an empty draft; separate Profile stays logged out",
      async () => {
        const c = await newConversation(profile);
        const run = await send(c, "读取草稿");
        const result = await done(c, run.id);
        assert.match(result.messages.at(-1)?.text ?? "", /登录态有效/);
        assert.doesNotMatch(result.messages.at(-1)?.text ?? "", /Alpha|Beta/);
        const separate = (await request<{ id: string }>("/profiles", { ...meta(), name: "独立身份" })).id;
        const d = await newConversation(separate);
        const other = await send(d, "读取草稿");
        const result2 = await done(d, other.id);
        assert.match(result2.messages.at(-1)?.text ?? "", /尚未登录/);
      },
    );
    await scenario(
      "provider failure preserves the page and unknown usage until explicit control",
      async () => {
        const failed = await send(a, "模拟失败");
        const result = await done(a, failed.id);
        assert.equal(result.runs.at(-1)?.status, "suspended");
        assert.equal(result.runs.at(-1)?.reason, "model_error");
        assert.equal(result.lease.state, "idle");
        assert.equal(result.browser.url, `${origin}/login`);
        assert.match(result.messages.at(-1)?.text ?? "", /model_stream_provider_error:unknown/);
        assert.match(result.messages.at(-1)?.text ?? "", /不会自动重发/);
        await delay(300);
        const calls = await runtime.tx(async (tx) =>
          (await tx.list("modelCalls")).filter((call) => call.runId === failed.id),
        );
        assert.equal(calls.length, 1, "no automatic retry while suspended");
        assert.equal(calls[0]?.state, "unknown");
        assert.equal(calls[0]?.usage, null);
        assert.ok((calls[0]?.reservedMicros ?? 0) > 0);
        assert.equal(result.actions.filter((action) => action.runId === failed.id).length, 0);
        await control(a, failed.id, "stop");
        await until(
          () => view(a),
          (v) => v.runs.at(-1)?.status === "stopped",
          "stop provider failure",
        );
        const next = await send(a, "读取草稿");
        assert.notEqual(next.id, failed.id);
        assert.match((await done(a, next.id)).messages.at(-1)?.text ?? "", /Alpha/);
      },
    );
    await scenario(
      "duplicate messages are idempotent; steering aborts the model and continues the same Run",
      async () => {
        const current = await view(a);
        const body = { ...meta(current.conversation.version), text: "保持运行" };
        const first = await request<{ id: string }>(`/conversations/${a}/messages`, body);
        const duplicate = await request<{ id: string }>(`/conversations/${a}/messages`, body);
        assert.equal(first.id, duplicate.id);
        await until(
          () => view(a),
          (v) => v.runs.some((r) => r.id === first.id && r.status === "running"),
          "running",
        );
        const oldEpoch = (await runtime.getExecution(first.id)).run.epoch;
        const steered = await send(a, "读取草稿");
        assert.equal(steered.id, first.id);
        const continued = await done(a, steered.id);
        assert.equal(continued.runs.at(-1)?.status, "completed");
        assert.match(continued.messages.at(-1)?.text ?? "", /Alpha/);
        assert.equal(continued.messages.filter((m) => m.role === "user" && m.runId === first.id).length, 2);
        assert.equal(
          (
            await gateway("/action", {
              runId: first.id,
              epoch: oldEpoch,
              toolCallId: "late",
              action: { type: "navigate", url: `${origin}/editor` },
            })
          ).status,
          409,
        );
      },
    );
    await scenario(
      "pause retains page; messages cannot resume; stale completion cannot end the run",
      async () => {
        const run = await send(a, "保持运行");
        await running(a, run.id);
        const old = await runtime.getExecution(run.id);
        await control(a, run.id, "pause");
        const paused = await done(a, run.id);
        assert.equal(paused.runs.at(-1)?.reason, "paused");
        assert.equal(paused.browser.url, `${origin}/login`);
        await gateway("/complete", {
          runId: run.id,
          epoch: old.run.epoch,
          status: "completed",
          summary: "late response",
          error: null,
        });
        const instruction = await send(a, "读取草稿");
        assert.equal(instruction.id, run.id);
        await delay(700);
        assert.equal((await view(a)).runs.at(-1)?.reason, "paused");
        assert.equal(
          (await view(a)).messages.some((m) => m.text === "late response"),
          false,
        );
        await control(a, run.id, "resume");
        const completed = await until(
          () => view(a),
          (v) => v.runs.at(-1)?.status === "completed",
          "resume",
        );
        assert.match(completed.messages.at(-1)?.text ?? "", /Alpha.*登录态有效/);
      },
    );
    await scenario(
      "handoff requires explicit return; rapid instructions are recorded exactly once",
      async () => {
        const run = await send(a, "保持运行");
        await running(a, run.id);
        await control(a, run.id, "handoff");
        const handoff = await done(a, run.id);
        assert.equal(handoff.lease.state, "human");
        for (const text of ["填写草稿 Replaced", "读取草稿"]) {
          const command = { ...meta((await view(a)).conversation.version), text };
          assert.equal((await request<{ id: string }>(`/conversations/${a}/messages`, command)).id, run.id);
          await request(`/conversations/${a}/messages`, command);
        }
        await delay(700);
        const waiting = await view(a);
        assert.equal(waiting.lease.state, "human");
        assert.equal(waiting.messages.filter((m) => m.runId === run.id && m.role === "user").length, 3);
        assert.equal(
          (await gateway("/observe", { runId: run.id, epoch: waiting.runs.at(-1)?.epoch })).status,
          409,
        );
        await control(a, run.id, "resume");
        const completed = await until(
          () => view(a),
          (v) => v.runs.at(-1)?.status === "completed",
          "return from handoff",
        );
        assert.match(completed.messages.at(-1)?.text ?? "", /Alpha/);
      },
    );
    await scenario("stop completes with Temporal worker frozen; late executor cannot revive it", async () => {
      const run = await send(a, "保持运行");
      await running(a, run.id);
      // Wait for browser acquisition/first observation before freezing the model executor.
      await until(() => runtime.tx((tx) => tx.get("checkpoints", run.id)), Boolean, "model checkpoint");
      worker.kill("SIGSTOP");
      try {
        await control(a, run.id, "stop");
        const stopped = await done(a, run.id);
        assert.equal(stopped.runs.at(-1)?.status, "stopped");
        assert.equal(stopped.lease.state, "idle");
        assert.equal(stopped.browser.url, `${origin}/login`);
      } finally {
        worker.kill("SIGCONT");
      }
      const next = await send(a, "读取草稿");
      assert.match((await done(a, next.id)).messages.at(-1)?.text ?? "", /Alpha/);
    });
    await scenario(
      "in-flight input drains before handoff; pre-dispatch stop cancels without input",
      async () => {
        const c = await newConversation(profile);
        // Manually drive a gateway action to hold the exact post-dispatch window.
        const id = await runtime.message(c, meta((await view(c)).conversation.version), "controlled action");
        await runtime.delivered(id);
        const e = await runtime.start(id);
        assert.ok(e);
        assert.equal((await gateway("/acquire", { runId: id, epoch: e.run.epoch })).status, 200);
        const input = gateway("/action", {
          runId: id,
          epoch: e.run.epoch,
          toolCallId: "slow-navigation",
          action: { type: "navigate", url: `${origin}/slow` },
        });
        try {
          await until(async () => visits.some((v) => v.url === "/slow"), Boolean, "navigation dispatched");
          await control(c, id, "handoff");
          await delay(150);
          assert.equal((await view(c)).runs.at(-1)?.status, "interrupting");
          assert.equal((await view(c)).lease.state, "revoking");
        } finally {
          releaseSlow();
        }
        assert.equal((await input).status, 200);
        const handed = await done(c, id);
        assert.equal(handed.lease.state, "human");
        await control(c, id, "resume");
        await until(
          () => view(c),
          (v) => v.runs.at(-1)?.status === "queued",
          "handoff returned",
        );
        const next = await runtime.start(id);
        assert.ok(next);
        const prepared = await runtime.prepareAction(id, next.run.epoch, "not-dispatched", {
          type: "navigate",
          url: `${origin}/should-not-open`,
        });
        await control(c, id, "stop");
        await assert.rejects(runtime.dispatch(prepared.id), /execution_revoked/);
        await done(c, id);
        assert.equal((await runtime.tx((tx) => tx.get("actions", prepared.id)))?.phase, "cancelled");
        assert.equal(
          visits.some((v) => v.url === "/should-not-open"),
          false,
        );
      },
    );
    await scenario("resume carries settled progress and never repeats the completed fill", async () => {
      const run = await send(a, "填写后等待 Gamma");
      const fills = () =>
        runtime.tx(async (tx) =>
          (await tx.list("actions")).filter(
            (action) =>
              action.runId === run.id && action.request.type === "fill" && action.outcome === "succeeded",
          ),
        );
      await until(fills, (rows) => rows.length === 1, "fill committed before pause");
      await control(a, run.id, "pause");
      const paused = await done(a, run.id);
      assert.equal(paused.runs.at(-1)?.reason, "paused");
      const completedAction = (await fills())[0]?.id;
      await control(a, run.id, "resume");
      const completed = await until(
        () => view(a),
        (v) => v.runs.at(-1)?.status === "completed",
        "resume settled progress",
      );
      assert.match(completed.messages.at(-1)?.text ?? "", /Gamma.*登录态有效/);
      assert.deepEqual(
        (await fills()).map((action) => action.id),
        [completedAction],
      );
    });
    async function showWorkspace(id: string) {
      if (!process.env.PBA_DESKTOP_BRIDGE_FILE) return;
      const bridge = JSON.parse(await readFile(process.env.PBA_DESKTOP_BRIDGE_FILE, "utf8")) as {
        cdpUrl: string;
      };
      const browser = await chromium.connectOverCDP(bridge.cdpUrl);
      try {
        const candidates = browser
          .contexts()
          .flatMap((c) => c.pages())
          .filter((p) => p.url().startsWith(process.env.PBA_DESKTOP_UI_URL ?? "missing"));
        let ui: (typeof candidates)[number] | undefined;
        for (const candidate of candidates)
          if (await candidate.evaluate(() => Boolean(window.desktopBrowser))) {
            ui = candidate;
            break;
          }
        assert.ok(ui, "find the app UI, not the initial browser tab on the same fixture origin");
        const v = await view(id);
        await ui.evaluate(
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
      } finally {
        await browser.close();
      }
    }
    async function approval(name: string) {
      await showWorkspace(a);
      const run = await send(a, `权限测试 ${name}`);
      const v = await until(
        () => view(a),
        (v) => v.runs.at(-1)?.reason === "approval",
        "approval",
      );
      const p = v.approvals.find((p) => p.status === "pending");
      assert.ok(p);
      const action = v.actions.find((a) => a.id === p.actionId);
      assert.ok(action);
      assert.equal(action.phase, "awaiting_approval");
      assert.equal(action.permission?.level, "L2");
      assert.equal(action.continuation, null, "UI does not receive the Pi transcript");
      return { run, p, action };
    }
    async function decide(id: string, digest: string, decision = "approved") {
      const body = { ...meta((await view(a)).conversation.version), digest, decision };
      await request(`/approvals/${id}/decision`, body);
      return body;
    }
    const completed = () =>
      until(
        () => view(a),
        (v) => v.runs.at(-1)?.status === "completed",
        "original Pi continuation",
      );
    await scenario(
      "R3: approval resumes the original Pi tool after worker restart, duplicate approval executes once",
      async () => {
        const { run, p, action } = await approval("发布内容");
        assert.equal(effects["0"] ?? 0, 0);
        const exit = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
        worker.kill("SIGTERM");
        await exit;
        worker = launch("worker");
        const body = await decide(p.id, p.digest);
        await request(`/approvals/${p.id}/decision`, body);
        const v = await completed();
        assert.equal(effects["0"], 1);
        assert.equal(v.browser.url, `${origin}/permissions`);
        const actions = v.actions.filter((a) => a.runId === run.id && a.request.type === "click");
        assert.equal(actions.length, 1);
        assert.equal(actions[0]?.id, action.id);
        assert.equal(actions[0]?.toolCallId, action.toolCallId);
        assert.equal(actions[0]?.replyPending, false);
        const checkpoint = await runtime.tx((tx) => tx.get("checkpoints", run.id));
        assert.ok(
          checkpoint?.messages.some(
            (m) =>
              m &&
              typeof m === "object" &&
              "toolCallId" in m &&
              m.toolCallId === action.toolCallId &&
              "role" in m &&
              m.role === "toolResult",
          ),
        );
        assert.match(v.messages.at(-1)?.text ?? "", /click_delivered/);
      },
    );
    if (process.env.PBA_DESKTOP_BRIDGE_FILE)
      await scenario(
        "R3: hidden native page pauses before click and resumes the identical action",
        async () => {
          const { run, p, action } = await approval("发布内容");
          const before = effects["0"] ?? 0;
          await showWorkspace(b);
          await decide(p.id, p.digest);
          const paused = await until(
            () => view(a),
            (v) => v.runs.at(-1)?.reason === "paused",
            "hidden workspace",
          );
          assert.equal(paused.actions.find((x) => x.id === action.id)?.phase, "ready");
          assert.equal(effects["0"], before);
          await showWorkspace(a);
          await control(a, run.id, "resume");
          const v = await completed();
          assert.equal(effects["0"], before + 1);
          assert.equal(v.actions.filter((x) => x.runId === run.id && x.request.type === "click").length, 1);
          assert.equal(v.actions.find((x) => x.id === action.id)?.outcome, "succeeded");
        },
      );
    await scenario("R3: email, order and deletion each require their own approval", async () => {
      for (const [name, index] of [
        ["发送邮件", "1"],
        ["提交订单", "2"],
        ["删除数据", "3"],
      ] as const) {
        const { p } = await approval(name);
        assert.equal(effects[index] ?? 0, 0);
        await decide(p.id, p.digest);
        await completed();
        assert.equal(effects[index], 1);
      }
    });
    await scenario("R3: denial and expiry return the original tool result without side effects", async () => {
      const before = effects["0"];
      const denied = await approval("发布内容");
      await decide(denied.p.id, denied.p.digest, "denied");
      assert.match((await completed()).messages.at(-1)?.text ?? "", /authorization_denied/);
      const expired = await approval("发布内容");
      await runtime.tx(async (tx) => {
        const p = await tx.get("approvals", expired.p.id);
        assert.ok(p);
        p.expiresAt = new Date(0).toISOString();
        await tx.put("approvals", p);
      });
      await decide(expired.p.id, expired.p.digest);
      assert.match((await completed()).messages.at(-1)?.text ?? "", /authorization_expired/);
      assert.equal(effects["0"], before);
    });
    await scenario("R3: changed form contents invalidate the exact saved approval", async () => {
      const before = effects["0"];
      const { p } = await approval("发布内容");
      tamper();
      await delay(350);
      await decide(p.id, p.digest);
      const v = await completed();
      assert.equal(effects["0"], before);
      assert.equal(v.approvals.find((a) => a.id === p.id)?.status, "invalidated");
      assert.match(v.messages.at(-1)?.text ?? "", /authorization_invalidated/);
    });
    await scenario("R3: new instructions and stop invalidate outstanding permissions", async () => {
      const before = effects["0"];
      const first = await approval("发布内容");
      await send(a, "读取草稿");
      await completed();
      await assert.rejects(
        runtime.permissions.decide(
          first.p.id,
          meta((await view(a)).conversation.version),
          first.p.digest,
          "approved",
        ),
        /approval_not_available/,
      );
      const second = await approval("发布内容");
      await control(a, second.run.id, "stop");
      await done(a, second.run.id);
      assert.equal((await view(a)).approvals.find((p) => p.id === second.p.id)?.status, "invalidated");
      assert.equal(effects["0"], before);
    });
    await scenario("R3: L3 payment grants human control but never an autonomous approval", async () => {
      const run = await send(a, "权限测试 支付");
      const v = await done(a, run.id);
      assert.equal(v.runs.at(-1)?.reason, "handoff");
      assert.equal(v.lease.state, "human");
      const action = v.actions.find((a) => a.runId === run.id && a.request.type === "click");
      assert.equal(action?.permission?.level, "L3");
      assert.equal(
        v.approvals.some((p) => p.actionId === action?.id),
        false,
      );
      assert.equal(effects["4"] ?? 0, 0);
      await control(a, run.id, "resume");
      await completed();
      assert.equal(effects["4"] ?? 0, 0);
    });
    await scenario(
      "R3: lost receipt is reconciled separately; human return never repeats the original action",
      async () => {
        const { run, p, action } = await approval("未知回执");
        await decide(p.id, p.digest);
        let v = await until(
          () => view(a),
          (v) => v.runs.at(-1)?.reason === "uncertain_action",
          "unknown outcome",
        );
        assert.equal(effects.unknown, 1);
        assert.equal(v.lease.state, "quarantined");
        assert.equal(v.allowedCommands.includes("resume"), false);
        assert.equal(v.browser.url, `${origin}/permissions`);
        await control(a, run.id, "handoff");
        await until(
          () => view(a),
          (v) => v.lease.state === "human",
          "inspect unknown result",
        );
        await request(`/actions/${action.id}/resolve`, {
          ...meta((await view(a)).conversation.version),
          conclusion: "unknown",
          evidence: "页面还没有可靠回执",
        });
        assert.equal((await view(a)).allowedCommands.includes("resume"), false);
        await request(`/actions/${action.id}/resolve`, {
          ...meta((await view(a)).conversation.version),
          conclusion: "occurred",
          evidence: "本地接收端记录确认提交一次",
        });
        await until(
          () => view(a),
          (v) => v.allowedCommands.includes("resume"),
          "reconciliation acknowledged",
        );
        await control(a, run.id, "resume");
        v = await completed();
        assert.equal(effects.unknown, 1);
        assert.equal(
          v.actions.find((a) => a.id === action.id)?.outcome,
          "unknown",
          "original receipt remains immutable",
        );
        assert.equal(v.reconciliations.filter((r) => r.actionId === action.id).length, 3);
        assert.match(v.messages.at(-1)?.text ?? "", /Human verified occurred/);
      },
    );
    await scenario("R3: stopping an unknown result cannot bypass quarantine via a new run", async () => {
      const { run, p, action } = await approval("未知回执");
      await decide(p.id, p.digest);
      await until(
        () => view(a),
        (v) => v.runs.at(-1)?.reason === "uncertain_action",
        "unknown",
      );
      await control(a, run.id, "stop");
      const next = await send(a, "读取草稿");
      await delay(600);
      assert.equal((await view(a)).runs.at(-1)?.status, "queued");
      await request(`/actions/${action.id}/resolve`, {
        ...meta((await view(a)).conversation.version),
        conclusion: "not_occurred",
        evidence: "模拟人工核实未发生，禁止自动重放原动作",
      });
      const v = await done(a, next.id);
      assert.equal(v.runs.at(-1)?.status, "completed");
      assert.equal(effects.unknown, 2);
    });
    await scenario("schema and phase boundaries protect ownership and do not persist cookies", async () => {
      const dump = await store.pool.query(
        "SELECT data FROM sessions UNION ALL SELECT data FROM profiles UNION ALL SELECT data FROM actions",
      );
      assert.doesNotMatch(JSON.stringify(dump.rows), /demo_login|HttpOnly|Cookie/);
      const actions = await store.pool.query("SELECT data FROM actions");
      assert.ok(actions.rows.length > 0);
      assert.ok(actions.rows.every((r) => ["settled", "cancelled"].includes(r.data.phase)));
    });
  } finally {
    releaseSlow();
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exit = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exit;
      clearTimeout(timer);
    }
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("R0: architectural dependency boundaries", async () => {
  async function files(root: string): Promise<string[]> {
    const rows = await readdir(root, { withFileTypes: true });
    return (
      await Promise.all(
        rows.map((r) =>
          r.isDirectory()
            ? files(`${root}/${r.name}`)
            : Promise.resolve(r.name.endsWith(".ts") ? [`${root}/${r.name}`] : []),
        ),
      )
    ).flat();
  }
  for (const file of await files("packages/agent/src"))
    assert.doesNotMatch(
      await readFile(file, "utf8"),
      /from\s+["'][^"']*(?:playwright|@pba\/persistence|@temporalio)/,
      file,
    );
  for (const file of await files("packages/runtime/src/domain"))
    assert.doesNotMatch(await readFile(file, "utf8"), /from\s+["'](?:node:|pg|playwright|@temporalio)/, file);
  const workflow = await readFile("apps/worker/src/workbench/workflow.ts", "utf8");
  assert.doesNotMatch(
    workflow,
    /\b(?:fetch|Date\.now|Math\.random)\s*\(|from\s+["'](?:node:|pg|@pba\/persistence|@pba\/browser)/,
  );
});
