import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Outbox } from "@pba/contracts/workbench";
import { SqliteWorkbenchStore } from "@pba/persistence/workbench";
import { Runtime } from "@pba/runtime";
import type { ExecutionResult } from "./activity.ts";
import { LocalOrchestrator } from "./local-orchestrator.ts";

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for condition");
}

async function createSqliteRuntime() {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  return { store, runtime };
}

test("LocalOrchestrator drains SqliteWorkbenchStore outbox through queued -> retryAfterMs -> end", async () => {
  const { store, runtime } = await createSqliteRuntime();
  const calls: Array<{ runId: string; attempt: number; at: number }> = [];
  const results: ExecutionResult[] = ["queued", { retryAfterMs: 25 }, { retryAfterMs: 0 }, "end"];
  const orchestrator = new LocalOrchestrator({
    runtime,
    pollIntervalMs: 15,
    queuedDelayMs: 20,
    executeRun: async (runId, _trace, _signal, attempt) => {
      calls.push({ runId, attempt, at: performance.now() });
      return results.shift() ?? "end";
    },
  });

  try {
    const profileId = await runtime.createProfile(
      { commandId: randomUUID(), expectedVersion: 0 },
      "Local Profile",
    );
    const conversationId = await runtime.createConversation(
      { commandId: randomUUID(), expectedVersion: 0 },
      profileId,
      "Local Run",
    );
    const view = await runtime.view(conversationId);
    const runId = await runtime.message(
      conversationId,
      { commandId: randomUUID(), expectedVersion: view.conversation.version },
      "Execute local workflow",
    );
    assert.equal((await runtime.pending()).length, 1);

    orchestrator.start();
    await waitUntil(() => calls.length === 4 && orchestrator.activeCount === 0);

    assert.deepEqual(await runtime.pending(), []);
    assert.equal(calls.length, 4);
    assert.ok(calls.every((call) => call.runId === runId && call.attempt === 1));
    assert.ok((calls[1]?.at ?? 0) - (calls[0]?.at ?? 0) >= 15);
    assert.ok((calls[2]?.at ?? 0) - (calls[1]?.at ?? 0) >= 20);
  } finally {
    await orchestrator.stop();
    await store.close();
  }
});

test("LocalOrchestrator deduplicates concurrent outbox items per runId while running distinct runs in parallel", async () => {
  const { store, runtime } = await createSqliteRuntime();
  const profileId = await runtime.createProfile(
    { commandId: randomUUID(), expectedVersion: 0 },
    "Dedup Profile",
  );
  const convA = await runtime.createConversation(
    { commandId: randomUUID(), expectedVersion: 0 },
    profileId,
    "Conv A",
  );
  const convB = await runtime.createConversation(
    { commandId: randomUUID(), expectedVersion: 0 },
    profileId,
    "Conv B",
  );
  const runA = await runtime.message(
    convA,
    { commandId: randomUUID(), expectedVersion: (await runtime.view(convA)).conversation.version },
    "Task A",
  );
  const runB = await runtime.message(
    convB,
    { commandId: randomUUID(), expectedVersion: (await runtime.view(convB)).conversation.version },
    "Task B",
  );

  // Simulate duplicate pending outbox rows for runA across polls.
  const duplicateOutbox: Outbox[] = [
    { id: "dup-1", workspaceId: runtime.workspaceId, runId: runA, delivered: false },
    { id: "dup-2", workspaceId: runtime.workspaceId, runId: runA, delivered: false },
  ];
  const deliveredDuplicates: string[] = [];
  let maxConcurrentForA = 0;
  let activeA = 0;
  let startedCountA = 0;
  const startedRuns = new Set<string>();
  let releaseRuns: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseRuns = resolve;
  });

  const orchestrator = new LocalOrchestrator({
    runtime: {
      pending: async () => [...(await runtime.pending()), ...duplicateOutbox.filter((o) => !o.delivered)],
      delivered: async (id) => {
        const dup = duplicateOutbox.find((o) => o.id === id);
        if (dup) {
          dup.delivered = true;
          deliveredDuplicates.push(id);
          return;
        }
        await runtime.delivered(id);
      },
    },
    pollIntervalMs: 15,
    executeRun: async (runId) => {
      startedRuns.add(runId);
      if (runId === runA) {
        startedCountA++;
        activeA++;
        maxConcurrentForA = Math.max(maxConcurrentForA, activeA);
      }
      await gate;
      if (runId === runA) activeA--;
      return "end";
    },
  });

  try {
    orchestrator.start();
    await waitUntil(() => startedRuns.has(runA) && startedRuns.has(runB));
    await delay(60);

    assert.equal(startedCountA, 1);
    assert.equal(maxConcurrentForA, 1);
    assert.equal(orchestrator.activeCount, 2);
    assert.deepEqual(deliveredDuplicates, ["dup-1", "dup-2"]);

    releaseRuns?.();
    await waitUntil(() => orchestrator.activeCount === 0);
    assert.deepEqual(await runtime.pending(), []);
  } finally {
    releaseRuns?.();
    await orchestrator.stop();
    await store.close();
  }
});

test("LocalOrchestrator applies bounded error backoff and exits cleanly after 5 consecutive errors", async () => {
  const { store, runtime } = await createSqliteRuntime();
  const previousTrace = process.env.PBA_TRACE_ENABLED;
  process.env.PBA_TRACE_ENABLED = "false";
  const attempts: Array<{ attempt: number; at: number }> = [];
  const orchestrator = new LocalOrchestrator({
    runtime,
    pollIntervalMs: 15,
    errorBackoffsMs: [15, 25, 35, 45],
    maxConsecutiveErrors: 5,
    executeRun: async (_runId, _trace, _signal, attempt) => {
      attempts.push({ attempt, at: performance.now() });
      throw new Error(`boom_${attempt}`);
    },
  });

  try {
    const profileId = await runtime.createProfile(
      { commandId: randomUUID(), expectedVersion: 0 },
      "Backoff Profile",
    );
    const convId = await runtime.createConversation(
      { commandId: randomUUID(), expectedVersion: 0 },
      profileId,
      "Failing Run",
    );
    await runtime.message(
      convId,
      { commandId: randomUUID(), expectedVersion: (await runtime.view(convId)).conversation.version },
      "Trigger backoff",
    );

    orchestrator.start();
    await waitUntil(() => attempts.length === 5 && orchestrator.activeCount === 0);

    assert.deepEqual(
      attempts.map((entry) => entry.attempt),
      [1, 2, 3, 4, 5],
    );
    const totalElapsed = (attempts[4]?.at ?? 0) - (attempts[0]?.at ?? 0);
    assert.ok(totalElapsed >= 100, `Expected bounded backoff >= 100ms, got ${totalElapsed}ms`);
    assert.equal(orchestrator.activeCount, 0);
  } finally {
    if (previousTrace === undefined) delete process.env.PBA_TRACE_ENABLED;
    else process.env.PBA_TRACE_ENABLED = previousTrace;
    await orchestrator.stop();
    await store.close();
  }
});

test("LocalOrchestrator stop() aborts active and sleeping runs promptly", async () => {
  const { store, runtime } = await createSqliteRuntime();
  let abortedObserved = false;
  let started = false;
  let calls = 0;

  const orchestrator = new LocalOrchestrator({
    runtime,
    pollIntervalMs: 15,
    executeRun: async (_runId, _trace, signal) => {
      calls++;
      started = true;
      signal.addEventListener(
        "abort",
        () => {
          abortedObserved = true;
        },
        { once: true },
      );
      return { retryAfterMs: 60000 };
    },
  });

  try {
    const profileId = await runtime.createProfile(
      { commandId: randomUUID(), expectedVersion: 0 },
      "Shutdown Profile",
    );
    const convId = await runtime.createConversation(
      { commandId: randomUUID(), expectedVersion: 0 },
      profileId,
      "Sleeping Run",
    );
    await runtime.message(
      convId,
      { commandId: randomUUID(), expectedVersion: (await runtime.view(convId)).conversation.version },
      "Sleep until stopped",
    );

    orchestrator.start();
    await waitUntil(() => started && orchestrator.activeCount === 1);

    const stopStart = performance.now();
    await orchestrator.stop();
    const stopDuration = performance.now() - stopStart;

    assert.equal(abortedObserved, true);
    assert.equal(calls, 1);
    assert.equal(orchestrator.running, false);
    assert.equal(orchestrator.activeCount, 0);
    assert.ok(stopDuration < 500, `Expected prompt shutdown (<500ms), got ${stopDuration}ms`);
  } finally {
    await orchestrator.stop();
    await store.close();
  }
});
