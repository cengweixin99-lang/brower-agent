import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Fastify from "fastify";
import { traceHttp } from "./http.ts";
import { context, safeAttributes, span, type TraceEvent, traceHeaders } from "./index.ts";

test("trace propagation, concurrency isolation, errors, privacy and report", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pba-trace-"));
  const old = process.env.PBA_TRACE_DIR;
  const enabled = process.env.PBA_TRACE_ENABLED;
  process.env.PBA_TRACE_DIR = directory;
  process.env.PBA_TRACE_ENABLED = "true";
  const server = Fastify();
  traceHttp(server, "gateway", true);
  server.post("/action", async () => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    return { traceId: context()?.traceId };
  });
  server.post("/fail", async () => {
    throw new Error("SECRET prompt Cookie=SECRET");
  });
  try {
    const ids = [randomUUID(), randomUUID()];
    await Promise.all(
      ids.map((runId) =>
        span("worker", "run.attempt", { runId }, async () => {
          const traceId = context()?.traceId;
          const result = await server.inject({
            method: "POST",
            url: "/action",
            headers: traceHeaders(),
            payload: { runId, prompt: "SECRET", epoch: 2 },
          });
          assert.equal(result.json().traceId, traceId);
          assert.equal(context()?.runId, runId);
        }),
      ),
    );
    await server.inject({ method: "POST", url: "/fail?token=SECRET", payload: { prompt: "SECRET" } });
    await assert.rejects(
      span("worker", "throw", {}, async () => {
        throw new Error("SECRET");
      }),
    );
    const raw = (
      await Promise.all((await readdir(directory)).map((file) => readFile(join(directory, file), "utf8")))
    ).join("");
    assert.ok(!raw.includes("SECRET"));
    const events = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceEvent);
    const attempts = events.filter((event) => event.event === "run.attempt" && event.status === "started");
    assert.equal(new Set(attempts.map((event) => event.traceId)).size, 2);
    for (const attempt of attempts) {
      const gateway = events.find(
        (event) => event.service === "gateway" && event.status === "ok" && event.traceId === attempt.traceId,
      );
      assert.equal(gateway?.parentSpanId, attempt.spanId);
      assert.equal(gateway?.runId, attempt.runId);
      assert.equal(gateway?.epoch, 2);
    }
    assert.ok(events.some((event) => event.status === "error" && event.errorType === "Error"));
    await writeFile(join(directory, "broken.jsonl"), '{"partial":');
    await symlink(join(directory, "missing-target"), join(directory, "unavailable.jsonl"));
    const report = JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/diagnose.mjs", "--dir", directory, "--run", ids[0] ?? "", "--json"],
        { encoding: "utf8" },
      ),
    ) as { total: number; damagedLines: number; unavailableFiles: number; incomplete: unknown[] };
    assert.equal(report.total, 4);
    assert.equal(report.damagedLines, 1);
    assert.equal(report.unavailableFiles, 1, "count unavailable files once across both passes");
    assert.equal(report.incomplete.length, 0);
    const api = Fastify();
    traceHttp(api, "api");
    const createdRun = randomUUID();
    api.post("/conversations/:id/messages", async () => ({ id: createdRun }));
    try {
      const response = await api.inject({
        method: "POST",
        url: `/conversations/${randomUUID()}/messages`,
        headers: { "x-pba-trace-id": randomUUID() },
        payload: { text: "SECRET" },
      });
      const apiReport = JSON.parse(
        execFileSync(
          process.execPath,
          ["scripts/diagnose.mjs", "--dir", directory, "--run", createdRun, "--json"],
          { encoding: "utf8" },
        ),
      ) as { events: TraceEvent[] };
      assert.equal(apiReport.events.length, 2);
      assert.equal(apiReport.events.at(-1)?.traceId, response.headers["x-pba-trace-id"]);
      assert.equal(apiReport.events.at(-1)?.runId, createdRun);
    } finally {
      await api.close();
    }
    const beforeDisabled = await readdir(directory);
    process.env.PBA_TRACE_ENABLED = "false";
    await span("disabled", "disabled", {}, async () => 1);
    assert.deepEqual(await readdir(directory), beforeDisabled);
    process.env.PBA_TRACE_ENABLED = "true";
    // A broken sink must not change business results.
    const blocked = join(directory, "not-directory");
    await writeFile(blocked, "x");
    process.env.PBA_TRACE_DIR = blocked;
    assert.equal(await span("worker", "sink.failed", {}, async () => 42), 42);
    process.env.PBA_TRACE_DIR = directory;
    const recoveredRun = randomUUID();
    await span("worker", "sink.healthy", { runId: recoveredRun }, async () => 42);
    const recovery = JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/diagnose.mjs", "--dir", directory, "--run", recoveredRun, "--json"],
        { encoding: "utf8" },
      ),
    ) as {
      writeFailures: number;
      integrity: { status: string; reasons: { kind: string }[] };
      events: TraceEvent[];
    };
    assert.equal(recovery.writeFailures, 2);
    assert.equal(recovery.integrity.status, "gaps_detected");
    assert.ok(recovery.integrity.reasons.some((r) => r.kind === "reported_write_failures"));
    assert.ok(
      !recovery.events.some((e) => e.event === "diagnostics.recovered"),
      "process-wide write failures must not be attributed to the next Run",
    );
    const rawRecovery = (
      await Promise.all(
        (
          await readdir(directory)
        )
          .filter((name) => name.startsWith("worker-"))
          .map((name) => readFile(join(directory, name), "utf8")),
      )
    ).join("");
    const health = rawRecovery
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceEvent)
      .filter((e) => e.event === "diagnostics.recovered");
    assert.equal(health.length, 1);
    assert.equal(health[0]?.attributes?.writeFailures, 2);
    assert.equal(health[0]?.runId, undefined);
  } finally {
    await server.close();
    if (old === undefined) delete process.env.PBA_TRACE_DIR;
    else process.env.PBA_TRACE_DIR = old;
    if (enabled === undefined) delete process.env.PBA_TRACE_ENABLED;
    else process.env.PBA_TRACE_ENABLED = enabled;
    await rm(directory, { recursive: true, force: true });
  }
});

test("safeAttributes preserves action names for all browser action and workspace tool types", () => {
  for (const action of [
    "navigate",
    "open_tab",
    "switch_tab",
    "close_tab",
    "click",
    "fill",
    "fill_section",
    "form_plan",
    "verify_form",
    "select_option",
    "set_checked",
    "upload_file",
    "submit_application",
    "verify_application",
    "read_page",
    "inspect_page",
    "capture_screenshot",
    "write_workspace_file",
    "list_workspace_files",
    "read_workspace_file",
  ]) {
    assert.equal(
      safeAttributes({ action, outcome: "succeeded" }).action,
      action,
      `expected action ${action}`,
    );
  }
  assert.equal(safeAttributes({ action: "untrusted_secret_value" }).action, undefined);
});
