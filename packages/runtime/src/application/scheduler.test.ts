import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { type Records, RuntimeError, validateRecord } from "@pba/contracts/workbench";
import type { RuntimeStore, Transaction } from "../ports/store.ts";
import { Runtime } from "./runtime.ts";
import { TaskScheduler } from "./scheduler.ts";

class MemoryRuntimeStore implements RuntimeStore {
  private readonly workspaces = new Map<string, Map<keyof Records, Map<string, Records[keyof Records]>>>();

  private tableMap(workspaceId: string, table: keyof Records): Map<string, Records[keyof Records]> {
    let ws = this.workspaces.get(workspaceId);
    if (!ws) {
      ws = new Map();
      this.workspaces.set(workspaceId, ws);
    }
    let tbl = ws.get(table);
    if (!tbl) {
      tbl = new Map();
      ws.set(table, tbl);
    }
    return tbl;
  }

  async transaction<T>(workspaceId: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
    const self = this;
    const tx: Transaction = {
      async get<K extends keyof Records>(table: K, id: string): Promise<Records[K] | null> {
        const value = self.tableMap(workspaceId, table).get(id);
        return value ? (structuredClone(value) as Records[K]) : null;
      },
      async list<K extends keyof Records>(table: K): Promise<Records[K][]> {
        return [...self.tableMap(workspaceId, table).values()].map((v) => structuredClone(v) as Records[K]);
      },
      async put<K extends keyof Records>(table: K, value: Records[K]): Promise<void> {
        validateRecord(table, value);
        if (value.workspaceId !== workspaceId) throw new RuntimeError("workspace_mismatch", 403);
        self.tableMap(workspaceId, table).set(value.id, structuredClone(value));
      },
      async delete<K extends keyof Records>(table: K, id: string): Promise<boolean> {
        return self.tableMap(workspaceId, table).delete(id);
      },
    };
    return work(tx);
  }
}

test("TaskScheduler fires once tasks once, auto-disables, and creates conversation + queued run + outbox", async () => {
  const store = new MemoryRuntimeStore();
  const wsId = randomUUID();
  const runtime = new Runtime(store, wsId, randomUUID);
  let nowMs = Date.parse("2026-05-01T10:00:00.000Z");

  const triggeredEvents: Array<{ taskId: string; runId: string; conversationId: string }> = [];
  const scheduler = new TaskScheduler({
    listWorkspaces: async () => [{ id: wsId }],
    runtimeFor: () => runtime,
    now: () => nowMs,
    onTriggered: (event) => triggeredEvents.push(event),
  });

  const task = await runtime.schedules.create(
    {
      name: "一次性检查",
      prompt: "打开页面并检查状态",
      schedule: { kind: "once", runAt: "2026-05-01T10:05:00.000Z" },
      timezone: "UTC",
    },
    nowMs,
  );
  assert.equal(task.enabled, true);
  assert.equal(task.nextRunAt, "2026-05-01T10:05:00.000Z");
  assert.equal(task.sessionMode, "new");

  // Before due time -> nothing fires.
  nowMs = Date.parse("2026-05-01T10:04:59.000Z");
  const early = await scheduler.tick();
  assert.equal(early.triggered.length, 0);

  // At exact due time -> fires once, auto-disables.
  nowMs = Date.parse("2026-05-01T10:05:00.000Z");
  const due = await scheduler.tick();
  assert.equal(due.triggered.length, 1);
  assert.equal(triggeredEvents.length, 1);
  const fired = due.triggered[0];
  assert.ok(fired);

  const after = await runtime.schedules.get(task.id, nowMs);
  assert.ok(after);
  assert.equal(after.enabled, false);
  assert.equal(after.nextRunAt, null);
  assert.equal(after.lastStatus, "running");
  assert.equal(after.lastRunId, fired.runId);
  assert.equal(after.lastConversationId, fired.conversationId);
  assert.equal(after.recentRuns.length, 1);
  assert.equal(after.recentRuns[0]?.trigger, "schedule");

  const outbox = await runtime.pending();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0]?.runId, fired.runId);

  const view = await runtime.view(fired.conversationId);
  assert.match(view.conversation.title, /^\[定时\] 一次性检查 /);
  assert.equal(view.messages[0]?.text, "打开页面并检查状态");
  assert.equal(view.runs[0]?.status, "queued");

  // Re-ticking does not fire again.
  nowMs = Date.parse("2026-05-01T10:06:00.000Z");
  const second = await scheduler.tick();
  assert.equal(second.triggered.length, 0);
});

test("TaskScheduler enforces overlap guard, reconciles run completion, and handles missed runs safely", async () => {
  const store = new MemoryRuntimeStore();
  const wsId = randomUUID();
  const runtime = new Runtime(store, wsId, randomUUID);
  let nowMs = Date.parse("2026-05-01T10:00:00.000Z");

  const scheduler = new TaskScheduler({
    listWorkspaces: async () => [{ id: wsId }],
    runtimeFor: () => runtime,
    now: () => nowMs,
    missedRunGraceMs: 5 * 60 * 1000, // 5 minutes
  });

  const task = await runtime.schedules.create(
    {
      name: "每10分钟巡检",
      prompt: "检查价格变化",
      schedule: { kind: "interval", everyMinutes: 10 },
      timezone: "UTC",
    },
    nowMs,
  );
  assert.equal(task.nextRunAt, "2026-05-01T10:10:00.000Z");

  // 1. Trigger within grace window (2 minutes late -> fires once)
  nowMs = Date.parse("2026-05-01T10:12:00.000Z");
  const first = await scheduler.tick();
  assert.equal(first.triggered.length, 1);
  const run1 = first.triggered[0]?.runId;
  assert.ok(run1);

  // Next scheduled run is 10:22:00. Leave run1 active (queued/running).
  nowMs = Date.parse("2026-05-01T10:22:00.000Z");
  const overlapped = await scheduler.tick();
  assert.equal(overlapped.triggered.length, 0);
  assert.equal(overlapped.skipped.length, 1);
  assert.equal(overlapped.skipped[0]?.reason, "previous_run_still_active");

  const afterSkip = await runtime.schedules.get(task.id, nowMs);
  assert.ok(afterSkip);
  assert.equal(afterSkip.lastStatus, "running");
  assert.equal(afterSkip.lastError, "previous_run_still_active");
  assert.equal(afterSkip.nextRunAt, "2026-05-01T10:32:00.000Z");

  // 2. Finish run1 -> status reconciles to completed
  const exec1 = await runtime.start(run1);
  assert.ok(exec1);
  await runtime.finish(run1, exec1.lease.epoch, "completed", "巡检完成，无异常", null, async () => {});
  nowMs = Date.parse("2026-05-01T10:25:00.000Z");
  const rec = await scheduler.tick();
  assert.equal(rec.reconciled, 1);
  const reconciled = await runtime.schedules.get(task.id, nowMs);
  assert.ok(reconciled);
  assert.equal(reconciled.lastStatus, "completed");
  assert.equal(reconciled.lastError, null);
  assert.equal(reconciled.recentRuns.find((r) => r.runId === run1)?.summary, "巡检完成，无异常");

  // 3. Simulate offline period (jump 4 hours past 10:32 -> missed_schedule_window, NO burst)
  nowMs = Date.parse("2026-05-01T14:32:00.000Z");
  const missed = await scheduler.tick();
  assert.equal(missed.triggered.length, 0);
  assert.equal(missed.skipped.length, 1);
  assert.equal(missed.skipped[0]?.reason, "missed_schedule_window");
  const afterMissed = await runtime.schedules.get(task.id, nowMs);
  assert.ok(afterMissed);
  assert.equal(afterMissed.nextRunAt, "2026-05-01T14:42:00.000Z");

  // 4. At 14:42:00 -> fires normally again
  nowMs = Date.parse("2026-05-01T14:42:00.000Z");
  const resumed = await scheduler.tick();
  assert.equal(resumed.triggered.length, 1);
});

test("TaskScheduler reuse session mode handles reuse, busy session, and archived session cleanly", async () => {
  const store = new MemoryRuntimeStore();
  const wsId = randomUUID();
  const runtime = new Runtime(store, wsId, randomUUID);
  let nowMs = Date.parse("2026-05-01T08:00:00.000Z");

  const profileId = await runtime.createProfile({ commandId: randomUUID(), expectedVersion: 0 }, "默认身份");
  const convId = await runtime.createConversation(
    { commandId: randomUUID(), expectedVersion: 0 },
    profileId,
    "固定巡检会话",
  );

  const task = await runtime.schedules.create(
    {
      name: "复用会话任务",
      prompt: "刷新仪表板",
      sessionMode: "reuse",
      conversationId: convId,
      schedule: { kind: "interval", everyMinutes: 15 },
      timezone: "UTC",
    },
    nowMs,
  );

  const scheduler = new TaskScheduler({
    listWorkspaces: async () => [{ id: wsId }],
    runtimeFor: () => runtime,
    now: () => nowMs,
  });

  // Manual trigger works on idle target conversation
  const manual = await runtime.schedules.triggerNow(task.id, nowMs);
  assert.equal(manual.conversationId, convId);
  assert.equal(manual.task.nextRunAt, "2026-05-01T08:15:00.000Z"); // manual run preserves schedule

  // Second manual trigger while active -> 409
  await assert.rejects(
    runtime.schedules.triggerNow(task.id, nowMs),
    (err: unknown) =>
      err instanceof RuntimeError &&
      err.statusCode === 409 &&
      err.message === "scheduled_task_already_running",
  );

  // Finish the manual run
  const started = await runtime.start(manual.runId);
  assert.ok(started);
  await runtime.finish(manual.runId, started.lease.epoch, "completed", "已刷新", null, async () => {});

  // Start an unrelated interactive run on convId so convId is busy
  const convView = await runtime.view(convId);
  const interactiveRun = await runtime.message(
    convId,
    { commandId: randomUUID(), expectedVersion: convView.conversation.version },
    "手动操作中",
  );

  // Due tick sees target session busy -> skips cleanly
  nowMs = Date.parse("2026-05-01T08:15:00.000Z");
  const busyTick = await scheduler.tick();
  assert.equal(busyTick.triggered.length, 0);
  assert.equal(busyTick.skipped[0]?.reason, "target_session_busy");

  // Finish interactive run, then archive convId -> next due tick records target_session_unavailable
  const startedInteractive = await runtime.start(interactiveRun);
  assert.ok(startedInteractive);
  await runtime.finish(
    interactiveRun,
    startedInteractive.lease.epoch,
    "completed",
    "手动完成",
    null,
    async () => {},
  );
  const preArchive = await runtime.view(convId);
  await runtime.archiveConversation(
    convId,
    { commandId: randomUUID(), expectedVersion: preArchive.conversation.version },
    true,
  );

  nowMs = Date.parse("2026-05-01T08:30:00.000Z");
  const archivedTick = await scheduler.tick();
  assert.equal(archivedTick.triggered.length, 0);
  assert.equal(archivedTick.failed[0]?.reason, "target_session_unavailable");
});

test("TaskScheduler graceful stop waits for in-flight tick and prevents further ticks", async () => {
  const store = new MemoryRuntimeStore();
  const wsId = randomUUID();
  const runtime = new Runtime(store, wsId, randomUUID);
  let releaseList: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let listCalls = 0;

  const scheduler = new TaskScheduler({
    listWorkspaces: async () => {
      listCalls++;
      if (listCalls === 1) await gate;
      return [{ id: wsId }];
    },
    runtimeFor: () => runtime,
    tickIntervalMs: 50,
  });

  scheduler.start();
  assert.equal(scheduler.running, true);
  const stopPromise = scheduler.stop();
  assert.equal(scheduler.running, false);

  let settled = false;
  void stopPromise.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(settled, false, "stop() must wait for in-flight tick");

  releaseList?.();
  await stopPromise;
  assert.equal(settled, true);
  assert.equal(listCalls, 1);
});
