import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createExecution } from "../apps/worker/src/workbench/activity.ts";
import { createMockPiModel } from "../packages/agent/src/pi/testing.ts";
import { span, type TraceEvent } from "../packages/diagnostics/src/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";
import { workbenchSite } from "./fixtures/sites/workbench.ts";

async function port() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
async function until(work: () => Promise<boolean>) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (await work()) return;
    await delay(100);
  }
  throw new Error("diagnostic integration timed out");
}

test("API outbox → Temporal → Worker → Gateway → local browser retains one causal trace", {
  timeout: 90000,
}, async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const directory = await mkdtemp(join(tmpdir(), "pba-chain-"));
  const traceDir = join(directory, "diagnostics");
  const oldTraceDir = process.env.PBA_TRACE_DIR;
  const oldEnabled = process.env.PBA_TRACE_ENABLED;
  const schema = `wb_trace_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const { server: site } = workbenchSite();
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const address = site.address();
  assert.ok(address && typeof address !== "string");
  const [apiPort, gatewayPort] = await Promise.all([port(), port()]);
  const token = randomUUID();
  const env = {
    ...process.env,
    PBA_WORKSPACE_ID: randomUUID(),
    PBA_WORKBENCH_SCHEMA: schema,
    PBA_WORKBENCH_QUEUE: schema,
    PBA_WORKBENCH_API_PORT: String(apiPort),
    PBA_WORKBENCH_GATEWAY_PORT: String(gatewayPort),
    PBA_WORKBENCH_TOKEN: token,
    PBA_MOCK_ORIGIN: `http://127.0.0.1:${address.port}`,
    PBA_WORKBENCH_PROFILES: join(directory, "profiles"),
    PBA_TRACE_DIR: traceDir,
    PBA_TRACE_ENABLED: "true",
    PBA_ALLOW_MODEL_CALLS: "false",
    PBA_MODEL_MODE: "mock",
    PBA_EXECUTION_MODE: "mock",
    PBA_DESKTOP_BRIDGE_FILE: "",
    PBA_WORKBENCH_CHATGPT_ENABLED: "false",
    PBA_WORKBENCH_CHATGPT_CHAT_AUTHORIZED: "false",
  };
  const children: ChildProcess[] = [];
  const stderr: string[] = [];
  const base = `http://127.0.0.1:${apiPort}`;
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  async function request(path: string, body?: unknown) {
    const response = await fetch(
      `${base}${path}`,
      body === undefined
        ? {}
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
    assert.equal(response.status, 200);
    return {
      value: (await response.json()) as {
        id: string;
        conversation: { version: number };
        runs: { status: string }[];
      },
      traceId: response.headers.get("x-pba-trace-id"),
    };
  }
  try {
    for (const app of ["browser-worker", "api", "worker"]) {
      const child = spawn(process.execPath, [`apps/${app}/src/workbench/main.ts`], {
        env,
        stdio: ["ignore", "ignore", "pipe"],
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr.push(chunk.toString());
        if (stderr.length > 100) stderr.shift();
      });
      children.push(child);
    }
    await until(async () =>
      fetch(`${base}/healthz`)
        .then((r) => r.ok)
        .catch(() => false),
    );
    const profile = (await request("/profiles", { ...meta(), name: "trace fixture" })).value.id;
    const conversation = (
      await request("/conversations", { ...meta(), profileId: profile, title: "trace fixture" })
    ).value.id;
    const version = (await request(`/conversations/${conversation}`)).value.conversation.version;
    const sent = await request(`/conversations/${conversation}/messages`, {
      ...meta(version),
      text: "填写草稿 TRACE_SECRET",
    });
    await until(
      async () => (await request(`/conversations/${conversation}`)).value.runs.at(-1)?.status === "completed",
    );
    const readEvents = async () =>
      (
        await Promise.all(
          (
            await readdir(traceDir)
          )
            .filter((name) => name.endsWith(".jsonl"))
            .map((name) => readFile(join(traceDir, name), "utf8")),
        )
      ).join("");
    await until(async () =>
      (await readEvents())
        .split("\n")
        .filter(Boolean)
        .some((line) => {
          const event = JSON.parse(line) as TraceEvent;
          return event.event === "activity.execute" && event.status === "ok";
        }),
    );
    const raw = await readEvents();
    assert.ok(!raw.includes("TRACE_SECRET") && !raw.includes(token));
    const events = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceEvent);
    const chain = events.filter((e) => e.traceId === sent.traceId);
    for (const event of [
      "workflow.schedule",
      "activity.execute",
      "run.attempt",
      "model.request",
      "model.provider",
      "model.first_event",
      "context.prepared",
      "model.context.prepared",
      "agent.tool",
      "observation.capture",
      "input.fill",
      "action.dispatch",
      "action.receipt",
      "checkpoint.persist",
      "db.transaction",
      "run.result",
    ])
      assert.ok(
        chain.some((e) => e.event === event),
        `missing ${event}`,
      );
    assert.equal(chain.find((e) => e.event === "activity.execute")?.attempt, 1);
    const starts = new Set(chain.filter((e) => e.status === "started").map((e) => e.spanId));
    for (const e of chain.filter((e) => e.status === "started" && e.parentSpanId))
      assert.ok(starts.has(e.parentSpanId ?? ""), `missing parent: ${e.service} ${e.event}`);
    const outbox = await store.pool.query<{ data: { trace: { traceId: string } } }>(
      "SELECT data FROM outbox WHERE id=$1",
      [sent.value.id],
    );
    assert.equal(outbox.rows[0]?.data.trace.traceId, sent.traceId);
    const report = JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/diagnose.mjs", "--dir", traceDir, "--run", sent.value.id, "--json"],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      ),
    ) as {
      incomplete: unknown[];
      outcomes: { runId: string; outcome: string }[];
      missingParents: unknown[];
      missingStarts: unknown[];
      cyclicParents: unknown[];
      quality: {
        runId: string;
        outcome: string;
        providerAttempts: number;
        actionsWithReceipts: number;
        actionOutcomes: Record<string, number>;
      }[];
    };
    assert.equal(report.incomplete.length, 0);
    assert.equal(report.missingParents.length, 0);
    assert.equal(report.missingStarts.length, 0);
    assert.equal(report.cyclicParents.length, 0);
    const quality = report.quality.find((run) => run.runId === sent.value.id);
    assert.ok(quality && quality.outcome === "completed");
    assert.ok(quality.providerAttempts > 0 && quality.actionsWithReceipts > 0);
    assert.ok((quality.actionOutcomes.succeeded ?? 0) > 0);
    assert.ok(report.outcomes.some((r) => r.runId === sent.value.id && r.outcome === "completed"));
    const summary = execFileSync(
      process.execPath,
      ["scripts/diagnose.mjs", "--dir", traceDir, "--run", sent.value.id, "--summary"],
      { encoding: "utf8" },
    );
    assert.match(summary, /incomplete spans: 0/);
    assert.match(summary, /QUALITY /);
    assert.match(summary, /INTEGRITY /);
    t.diagnostic(
      summary
        .split("\n")
        .filter((line) => /^(Events:|RUN |QUALITY |INTEGRITY )/.test(line))
        .join("\n"),
    );
    // A real rolled-back write must never become a durable outcome in the report.
    const rolledBack = randomUUID();
    process.env.PBA_TRACE_DIR = traceDir;
    process.env.PBA_TRACE_ENABLED = "true";
    await assert.rejects(
      span("fixture", "rollback.fixture", { runId: rolledBack }, () =>
        store.transaction(env.PBA_WORKSPACE_ID, async (tx) => {
          const original = await tx.get("runs", sent.value.id);
          assert.ok(original);
          await tx.put("runs", { ...original, id: rolledBack });
          throw new Error("TRACE_SECRET");
        }),
      ),
      /TRACE_SECRET/,
    );
    const rollbackReport = JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/diagnose.mjs", "--dir", traceDir, "--run", rolledBack, "--json"],
        { encoding: "utf8" },
      ),
    ) as { outcomes: unknown[]; events: TraceEvent[] };
    assert.deepEqual(rollbackReport.outcomes, []);
    assert.ok(rollbackReport.events.some((e) => e.event === "db.rollback" && e.status === "ok"));
    assert.ok(rollbackReport.events.some((e) => e.event === "record.staged.runs"));
    assert.ok(!(await readEvents()).includes("TRACE_SECRET"));

    // Stop the dispatcher/executor, leaving the gateway's independent timer alive.
    // Neither control intent below has an HTTP/worker diagnostic context.
    await Promise.all(
      children.slice(1).map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        await exited;
        clearTimeout(timer);
      }),
    );
    const runtime = new Runtime(store, env.PBA_WORKSPACE_ID, randomUUID);
    const controlled = await runtime.message(
      conversation,
      meta((await runtime.view(conversation)).conversation.version),
      "control fixture",
    );
    const active = await runtime.start(controlled);
    assert.ok(active);
    await runtime.requestHandoff(controlled, active.run.epoch, "manual verification");
    await until(async () => (await runtime.getExecution(controlled)).run.status === "suspended");
    const controlReport = () =>
      JSON.parse(
        execFileSync(
          process.execPath,
          ["scripts/diagnose.mjs", "--dir", traceDir, "--run", controlled, "--json"],
          { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        ),
      ) as { outcomes: { runId: string; outcome: string }[]; events: TraceEvent[]; incomplete: unknown[] };
    await until(async () =>
      controlReport().outcomes.some((r) => r.runId === controlled && r.outcome === "suspended"),
    );
    await runtime.stop(controlled, meta((await runtime.view(conversation)).conversation.version));
    await until(async () => (await runtime.getExecution(controlled)).run.status === "stopped");
    await until(async () =>
      controlReport().outcomes.some((r) => r.runId === controlled && r.outcome === "stopped"),
    );
    const acknowledged = controlReport();
    assert.equal(acknowledged.incomplete.length, 0);
    assert.ok(acknowledged.events.some((e) => e.event === "control.reconcile" && e.status === "ok"));
    assert.ok(acknowledged.events.some((e) => e.event === "db.commit" && e.status === "ok"));
    t.diagnostic(
      "Background control without request context: suspended → stopped commits present in Run report",
    );

    // The real gateway still owns browser execution; only the model is mocked.
    const rejected = await runtime.message(
      conversation,
      meta((await runtime.view(conversation)).conversation.version),
      "TRACE_SECRET budget fixture",
    );
    const model = createMockPiModel(() => assert.fail("rejected reservation must not call provider"));
    const execute = createExecution(
      runtime,
      `http://127.0.0.1:${gatewayPort}`,
      token,
      env.PBA_MOCK_ORIGIN,
      undefined,
      undefined,
      undefined,
      {
        create: () => model,
        pricing: {
          provider: model.model.provider,
          model: model.model.id,
          version: "local-token-v1",
          currency: "TOKENS",
          rates: { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 1000000 },
        },
        limit: 1,
        maxRequests: 7,
      },
    );
    await execute(rejected, new AbortController().signal);
    await until(async () => (await runtime.getExecution(rejected)).run.status === "suspended");
    const rejectedView = await runtime.view(conversation);
    assert.equal(rejectedView.lease.state, "idle");
    assert.equal(rejectedView.runs.at(-1)?.reason, "budget");
    assert.equal(rejectedView.costs.at(-1)?.requests, 0);
    assert.equal(rejectedView.costs.at(-1)?.availableMicros, 1);
    assert.equal(
      rejectedView.messages.filter((m) => m.runId === rejected && m.role === "assistant").length,
      1,
    );
    const refusalReport = () =>
      JSON.parse(
        execFileSync(
          process.execPath,
          ["scripts/diagnose.mjs", "--dir", traceDir, "--run", rejected, "--json"],
          { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        ),
      ) as {
        events: TraceEvent[];
        incomplete: unknown[];
        outcomes: { outcome: string }[];
        quality: { lastBudgetRefusal: { remainingRequests: number }; providerAttempts: number }[];
      };
    await until(async () => refusalReport().outcomes.some((r) => r.outcome === "suspended"));
    const refused = refusalReport();
    // Input allowance now rejects before a provider reservation is constructed.
    // No synthetic reserve/span should be manufactured for this preflight pause.
    assert.ok(!refused.events.some((e) => e.event === "model.reserve"));
    assert.ok(
      !refused.events.some((e) => ["model.dispatch", "model.provider", "action.dispatch"].includes(e.event)),
    );
    assert.equal(refused.incomplete.length, 0);
    assert.equal(refused.quality[0]?.providerAttempts, 0);
    const refusalSummary = execFileSync(
      process.execPath,
      ["scripts/diagnose.mjs", "--dir", traceDir, "--run", rejected, "--summary"],
      { encoding: "utf8" },
    );
    assert.match(refusalSummary, /suspended/);
    assert.ok(!(await readEvents()).includes("TRACE_SECRET"));
    await runtime.stop(rejected, meta((await runtime.view(conversation)).conversation.version));
    await until(async () => (await runtime.getExecution(rejected)).run.status === "stopped");
    await until(async () => refusalReport().outcomes.some((r) => r.outcome === "stopped"));
    t.diagnostic(
      "Local token admission refusal: 7 requests remain; no provider/action dispatch; suspended → stopped agrees with ledger and trace",
    );
  } catch (error) {
    console.error(stderr.join("").slice(-6000));
    throw error;
  } finally {
    if (oldTraceDir === undefined) delete process.env.PBA_TRACE_DIR;
    else process.env.PBA_TRACE_DIR = oldTraceDir;
    if (oldEnabled === undefined) delete process.env.PBA_TRACE_ENABLED;
    else process.env.PBA_TRACE_ENABLED = oldEnabled;
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        await exited;
        clearTimeout(timer);
      }),
    );
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
