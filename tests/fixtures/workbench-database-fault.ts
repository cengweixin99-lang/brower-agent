import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { span } from "../../packages/diagnostics/src/index.ts";
import { WorkbenchStore } from "../../packages/persistence/src/workbench/store.ts";

const schema = process.env.PBA_TEST_SCHEMA;
assert.ok(schema && process.env.DATABASE_URL);
const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
const mode = process.argv[2];
const workspace = randomUUID();
const runId = randomUUID();
const profile = { id: randomUUID(), workspaceId: workspace, name: "DATABASE_TEST_SECRET" };
try {
  await store.initialize();
  if (mode === "initialize") {
    // Keep initialization deterministically inside a transaction/query, then kill
    // only that isolated backend. A failed rollback must not replace 57P01.
    const blocker = await store.pool.connect();
    try {
      await blocker.query("SELECT pg_advisory_lock(hashtext($1))", [schema]);
      const initialized = assert.rejects(store.initialize(), { code: "57P01" });
      let victim: number | undefined;
      const deadline = Date.now() + 5000;
      while (!victim && Date.now() < deadline) {
        const rows = await blocker.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND pid <> pg_backend_pid() AND wait_event='advisory'",
          [`workbench/${schema}/${process.pid}`],
        );
        victim = rows.rows[0]?.pid;
        if (!victim) await delay(20);
      }
      assert.ok(victim, "isolated initialization must be waiting on its schema lock");
      await blocker.query("SELECT pg_terminate_backend($1)", [victim]);
      await initialized;
    } finally {
      blocker.release(true); // Drop the session-level test lock even on failure.
    }
    await store.initialize();
  } else {
    const initial = await store.pool.connect();
    assert.equal(initial.listenerCount("error"), 0, "initialization listener was removed");
    initial.release();
    let borrowed: typeof initial | undefined;
    let invocations = 0;
    let removals = 0;
    store.pool.once("acquire", (client) => {
      borrowed = client;
    });
    store.pool.on("remove", () => {
      removals++;
    });
    const original = new Error("DATABASE_TEST_SECRET: original application failure");
    const failed = span("fixture", "database.fault", { runId }, () =>
      store.transaction(workspace, async (tx) => {
        invocations++;
        assert.ok(borrowed);
        await borrowed.query("SET LOCAL idle_in_transaction_session_timeout='200ms'");
        await tx.put("profiles", profile);
        if (mode === "frozen") {
          await new Promise<void>((resolve) => {
            process.once("message", () => resolve());
            process.send?.({ phase: "idle" });
          });
          await delay(100); // Allow pending socket errors to be delivered after SIGCONT.
        } else if (mode === "rollback") {
          await borrowed.end();
          throw original;
        } else {
          await delay(600); // No query is active when PostgreSQL terminates the client.
        }
        return "must not report success";
      }),
    );
    if (mode === "rollback") await assert.rejects(failed, (error: unknown) => error === original);
    else await assert.rejects(failed, { code: "25P03" });
    assert.equal(invocations, 1, "never replay the transaction callback");
    assert.ok(removals > 0, "failed client must be evicted, not returned to the idle pool");
    assert.equal(await store.transaction(workspace, (tx) => tx.get("profiles", profile.id)), null);
    // Reuse a healthy replacement repeatedly: listeners must not accumulate.
    for (let i = 0; i < 3; i++) {
      let healthy: typeof initial | undefined;
      store.pool.once("acquire", (client) => {
        healthy = client;
      });
      await store.transaction(workspace, async (tx) => {
        assert.ok(healthy);
        assert.notEqual(healthy, borrowed);
        assert.equal(healthy.listenerCount("error"), 1);
        await tx.put("profiles", profile);
      });
      assert.equal(healthy?.listenerCount("error"), 1, "only the pool idle listener remains");
    }
    assert.deepEqual(await store.transaction(workspace, (tx) => tx.get("profiles", profile.id)), profile);
  }
  console.log(JSON.stringify({ mode, runId, survived: true }));
} finally {
  await store.close();
}
