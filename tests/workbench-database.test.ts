import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TraceEvent } from "../packages/diagnostics/src/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";

test("a frozen transaction releases its lock before a waiting control read times out", {
  timeout: 15000,
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_lockorder_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const workspace = randomUUID();
  let markEntered = () => {};
  let unfreeze = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    unfreeze = resolve;
  });
  let invocations = 0;
  const owner = assert.rejects(
    store.transaction(workspace, async () => {
      invocations++;
      markEntered();
      await release; // Simulate a frozen executor holding the advisory lock.
    }),
    { code: "25P03" },
  );
  try {
    await entered;
    assert.deepEqual(await store.transaction(workspace, (tx) => tx.list("runs")), []);
    assert.equal(invocations, 1, "do not replay a transaction to recover its lock");
  } finally {
    unfreeze();
    await owner;
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
  }
});

for (const mode of ["idle", "frozen", "rollback", "initialize"]) {
  test(`database client failure is contained without transaction replay: ${mode}`, {
    timeout: 20000,
  }, async (t) => {
    assert.ok(process.env.DATABASE_URL);
    const schema = `wb_dbfault_${randomUUID().replaceAll("-", "")}`;
    const directory = await mkdtemp(join(tmpdir(), "pba-dbfault-"));
    const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
    await store.initialize();
    const child = spawn(process.execPath, ["tests/fixtures/workbench-database-fault.ts", mode], {
      env: {
        ...process.env,
        PBA_TEST_SCHEMA: schema,
        PBA_TRACE_DIR: directory,
        PBA_TRACE_ENABLED: "true",
        PBA_ALLOW_MODEL_CALLS: "false",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stdout = "",
      stderr = "",
      frozen = false;
    let resumeTimer: ReturnType<typeof setTimeout> | undefined;
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("message", () => {
      assert.equal(mode, "frozen");
      frozen = child.kill("SIGSTOP");
      resumeTimer = setTimeout(() => {
        child.kill("SIGCONT");
        if (child.connected) child.send("resume");
      }, 800);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      // Keep raw driver/PG error bodies out of the test report.
      if (code !== 0)
        t.diagnostic(
          `child failed: unhandled_error=${stderr.includes("Unhandled 'error' event")}; idle_timeout=${stderr.includes("25P03")}`,
        );
      assert.equal(code, 0, "database fault must reject the operation without killing its process");
      assert.equal(frozen, mode === "frozen");
      const result = JSON.parse(stdout) as { survived: boolean; runId: string };
      assert.equal(result.survived, true);
      const raw = (
        await Promise.all((await readdir(directory)).map((name) => readFile(join(directory, name), "utf8")))
      ).join("");
      assert.ok(!raw.includes("DATABASE_TEST_SECRET"));
      const events = raw
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as TraceEvent);
      if (mode === "idle" || mode === "frozen") {
        assert.ok(
          events.some(
            (e) => e.event === "db.connection.lost" && e.errorCode === "25P03" && e.runId === result.runId,
          ),
        );
        assert.ok(
          events.some(
            (e) => e.event === "db.transaction" && e.status === "error" && e.runId === result.runId,
          ),
        );
        assert.ok(
          !events.some((e) => e.event === "db.commit" && e.status === "ok" && e.runId === result.runId),
        );
      }
      if (mode === "rollback") assert.ok(events.some((e) => e.event === "db.rollback.failed"));
    } finally {
      clearTimeout(timer);
      clearTimeout(resumeTimer);
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGKILL");
        await exited;
      }
      await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
