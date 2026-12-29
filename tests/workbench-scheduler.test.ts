import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { workbenchServer } from "../apps/api/src/workbench/server.ts";
import { LocalOrchestrator } from "../apps/worker/src/workbench/local-orchestrator.ts";
import type {
  ScheduledTask,
  ScheduledTaskListResponse,
  ScheduledTaskRunsResponse,
  ScheduledTaskTriggerResponse,
  WorkspaceDir,
} from "../packages/contracts/src/workbench/index.ts";
import { SqliteWorkbenchStore } from "../packages/persistence/src/workbench/sqlite-store.ts";
import { Runtime, TaskScheduler, WorkspaceRegistry } from "../packages/runtime/src/index.ts";

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for condition");
}

test("SqliteWorkbenchStore migrates an existing v6 database in-place to v7 without losing data", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "pba-sqlite-v6-"));
  const dbPath = path.join(tmpDir, "workbench.db");
  const wsId = randomUUID();
  const profileId = randomUUID();

  try {
    // Seed a real v6 schema database directly.
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    raw.exec("CREATE TABLE workbench_schema(version INTEGER PRIMARY KEY CHECK(version = 6));");
    raw.exec("INSERT INTO workbench_schema(version) VALUES (6);");
    const v6Tables = [
      "profiles",
      "sessions",
      "conversations",
      "runs",
      "budgets",
      "modelCalls",
      "leases",
      "messages",
      "actions",
      "approvals",
      "reconciliations",
      "progress",
      "checkpoints",
      "contexts",
      "commands",
      "outbox",
      "events",
    ];
    for (const table of v6Tables) {
      raw.exec(
        `CREATE TABLE "${table}" (workspace_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, CHECK(json_extract(data, '$.id') = id AND json_extract(data, '$.workspaceId') = workspace_id), PRIMARY KEY(workspace_id, id));`,
      );
    }
    raw
      .prepare('INSERT INTO "profiles"(workspace_id, id, data) VALUES(?, ?, ?)')
      .run(wsId, profileId, JSON.stringify({ id: profileId, workspaceId: wsId, name: "历史身份" }));
    raw.close();

    // Open with updated SqliteWorkbenchStore -> seamless v6 -> v7 upgrade.
    const store = new SqliteWorkbenchStore(dbPath);
    await store.initialize();
    await store.initialize(); // idempotent at v7
    try {
      const versionRow = store.db.prepare("SELECT version FROM workbench_schema").get() as
        | { version?: unknown }
        | undefined;
      assert.equal(versionRow?.version, 7);

      const runtime = new Runtime(store, wsId, randomUUID);
      const profiles = await runtime.profiles();
      assert.equal(profiles.length, 1);
      assert.equal(profiles[0]?.name, "历史身份");

      const created = await runtime.schedules.create(
        {
          name: "升级后定时任务",
          prompt: "检查网页状态",
          schedule: { kind: "daily", time: "09:30" },
          timezone: "Asia/Shanghai",
        },
        Date.parse("2026-05-01T00:00:00.000Z"),
      );
      assert.equal((await runtime.schedules.list()).length, 1);
      assert.equal(await runtime.schedules.remove(created.id), true);
      assert.equal(await runtime.schedules.remove(created.id), false);
      assert.equal((await runtime.schedules.list()).length, 0);
    } finally {
      await store.close();
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Scheduled Tasks REST API supports CRUD, multi-workspace scope=all, validation, manual run, and workspace cleanup", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "pba-sched-api-"));
  const defaultWorkspaceId = "00000000-0000-4000-8000-000000000001";
  const store = new SqliteWorkbenchStore(path.join(tmpDir, "workbench.db"));
  await store.initialize();
  let nowMs = Date.parse("2026-05-01T00:00:00.000Z");

  const defaultRuntime = new Runtime(store, defaultWorkspaceId, randomUUID);
  const registry = new WorkspaceRegistry({
    dataDir: path.join(tmpDir, "data"),
    defaultWorkspaceId,
  });
  const server = workbenchServer(defaultRuntime, undefined, undefined, undefined, {
    registry,
    now: () => nowMs,
  });

  try {
    // Create a second workspace
    const wsRes = await server.inject({
      method: "POST",
      url: "/workspaces",
      payload: { name: "运营工作区" },
    });
    assert.equal(wsRes.statusCode, 201);
    const wsOps = wsRes.json() as WorkspaceDir;

    // 1. Validation errors
    const badCron = await server.inject({
      method: "POST",
      url: "/scheduled-tasks",
      payload: {
        name: "坏 Cron",
        prompt: "测试",
        schedule: { kind: "cron", expression: "99 * * * *" },
      },
    });
    assert.equal(badCron.statusCode, 400);
    assert.equal((badCron.json() as { error: string }).error, "invalid_cron_expression");

    const badTz = await server.inject({
      method: "POST",
      url: "/scheduled-tasks",
      payload: {
        name: "坏时区",
        prompt: "测试",
        schedule: { kind: "daily", time: "09:00" },
        timezone: "Mars/Olympus",
      },
    });
    assert.equal(badTz.statusCode, 400);
    assert.equal((badTz.json() as { error: string }).error, "invalid_timezone");

    const pastOnce = await server.inject({
      method: "POST",
      url: "/scheduled-tasks",
      payload: {
        name: "过期一次性任务",
        prompt: "测试",
        schedule: { kind: "once", runAt: "2026-04-30T23:59:00.000Z" },
        timezone: "UTC",
      },
    });
    assert.equal(pastOnce.statusCode, 400);
    assert.equal((pastOnce.json() as { error: string }).error, "schedule_in_past");

    // 2. Create tasks in default workspace and wsOps
    const createDefault = await server.inject({
      method: "POST",
      url: "/scheduled-tasks",
      payload: {
        name: "默认早报",
        prompt: "抓取今日头条",
        schedule: { kind: "daily", time: "09:00" },
        timezone: "Asia/Shanghai",
      },
    });
    assert.equal(createDefault.statusCode, 201);
    const taskDefault = createDefault.json() as ScheduledTask;
    assert.equal(taskDefault.workspaceId, defaultWorkspaceId);
    assert.equal(taskDefault.nextRunAt, "2026-05-01T01:00:00.000Z");

    const createOps = await server.inject({
      method: "POST",
      url: "/scheduled-tasks",
      payload: {
        workspaceId: wsOps.id,
        name: "竞品巡检",
        prompt: "访问竞品官网检查价格",
        schedule: { kind: "interval", everyMinutes: 30 },
        timezone: "Asia/Shanghai",
      },
    });
    assert.equal(createOps.statusCode, 201);
    const taskOps = createOps.json() as ScheduledTask;
    assert.equal(taskOps.workspaceId, wsOps.id);

    // 3. Workspace-scoped GET vs ?scope=all (even when x-pba-workspace-id header is sent!)
    const scopedOps = (
      await server.inject({
        method: "GET",
        url: "/scheduled-tasks",
        headers: { "x-pba-workspace-id": wsOps.id },
      })
    ).json() as ScheduledTaskListResponse;
    assert.deepEqual(
      scopedOps.tasks.map((t) => t.id),
      [taskOps.id],
    );

    const allWithHeader = (
      await server.inject({
        method: "GET",
        url: "/scheduled-tasks?scope=all",
        headers: { "x-pba-workspace-id": wsOps.id },
      })
    ).json() as ScheduledTaskListResponse;
    assert.equal(allWithHeader.tasks.length, 2);

    // 4. PATCH toggle & edit across workspaces (even when header points to default workspace)
    const disabledRes = await server.inject({
      method: "PATCH",
      url: `/scheduled-tasks/${taskOps.id}`,
      headers: { "x-pba-workspace-id": defaultWorkspaceId },
      payload: { enabled: false, name: "竞品巡检（已暂停）" },
    });
    assert.equal(disabledRes.statusCode, 200);
    const disabledTask = disabledRes.json() as ScheduledTask;
    assert.equal(disabledTask.enabled, false);
    assert.equal(disabledTask.nextRunAt, null);
    assert.equal(disabledTask.name, "竞品巡检（已暂停）");

    // 5. Manual trigger via POST /run works even while disabled, and blocks duplicate while running
    const runRes = await server.inject({
      method: "POST",
      url: `/scheduled-tasks/${taskOps.id}/run`,
    });
    assert.equal(runRes.statusCode, 200);
    const triggered = runRes.json() as ScheduledTaskTriggerResponse;
    assert.equal(triggered.task.lastStatus, "running");
    assert.equal(triggered.task.lastRunId, triggered.runId);
    assert.equal(triggered.task.lastConversationId, triggered.conversationId);

    const dupRun = await server.inject({
      method: "POST",
      url: `/scheduled-tasks/${taskOps.id}/run-now`,
    });
    assert.equal(dupRun.statusCode, 409);
    assert.equal((dupRun.json() as { error: string }).error, "scheduled_task_already_running");

    // 6. Runs history endpoint hydrates live status when run completes
    const opsRuntime = new Runtime(store, wsOps.id, randomUUID);
    const started = await opsRuntime.start(triggered.runId);
    assert.ok(started);
    await opsRuntime.finish(
      triggered.runId,
      started.lease.epoch,
      "completed",
      "竞品价格无变化",
      null,
      async () => {},
    );
    nowMs += 60_000;

    const runsRes = await server.inject({
      method: "GET",
      url: `/scheduled-tasks/${taskOps.id}/runs`,
    });
    assert.equal(runsRes.statusCode, 200);
    const runsBody = runsRes.json() as ScheduledTaskRunsResponse;
    assert.equal(runsBody.taskId, taskOps.id);
    assert.equal(runsBody.runs.length, 1);
    assert.equal(runsBody.runs[0]?.status, "completed");
    assert.equal(runsBody.runs[0]?.summary, "竞品价格无变化");

    // 7. Deleting wsOps cleans up its scheduled tasks; DELETE /scheduled-tasks/:id deletes taskDefault
    const delWs = await server.inject({ method: "DELETE", url: `/workspaces/${wsOps.id}` });
    assert.equal(delWs.statusCode, 200);
    assert.equal((await opsRuntime.schedules.list()).length, 0);

    const delTask = await server.inject({
      method: "DELETE",
      url: `/scheduled-tasks/${taskDefault.id}`,
    });
    assert.equal(delTask.statusCode, 200);
    const remaining = (
      await server.inject({ method: "GET", url: "/scheduled-tasks?scope=all" })
    ).json() as ScheduledTaskListResponse;
    assert.equal(remaining.tasks.length, 0);
  } finally {
    await server.close();
    await store.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("End-to-end: TaskScheduler triggers a scheduled task in a newly created workspace and LocalOrchestrator executes it with zero paid LLM calls", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "pba-sched-e2e-"));
  const defaultWorkspaceId = "00000000-0000-4000-8000-000000000001";
  const store = new SqliteWorkbenchStore(path.join(tmpDir, "workbench.db"));
  await store.initialize();
  let nowMs = Date.parse("2026-05-01T00:59:00.000Z");

  const registry = new WorkspaceRegistry({
    dataDir: path.join(tmpDir, "data"),
    defaultWorkspaceId,
  });
  const runtimeCache = new Map<string, Runtime>();
  const runtimeFor = (workspaceId: string): Runtime => {
    let cached = runtimeCache.get(workspaceId);
    if (!cached) {
      cached = new Runtime(store, workspaceId, randomUUID);
      runtimeCache.set(workspaceId, cached);
    }
    return cached;
  };

  // Start LocalOrchestrator BEFORE the new workspace exists to verify dynamic workspace discovery!
  const executedRuns: string[] = [];
  const orchestrator = new LocalOrchestrator({
    runtime: runtimeFor(defaultWorkspaceId),
    runtimes: async () => (await registry.list()).map((ws) => runtimeFor(ws.id)),
    pollIntervalMs: 15,
    executeRun: async (runId) => {
      for (const ws of await registry.list()) {
        const wsRuntime = runtimeFor(ws.id);
        try {
          const started = await wsRuntime.start(runId);
          if (!started) continue;
          await wsRuntime.finish(
            runId,
            started.lease.epoch,
            "completed",
            `自动执行完成: ${started.run.goal}`,
            null,
            async () => {},
          );
          executedRuns.push(runId);
          return "end";
        } catch {
          // Run belongs to another workspace.
        }
      }
      return "end";
    },
  });

  const scheduler = new TaskScheduler({
    listWorkspaces: () => registry.list(),
    runtimeFor,
    now: () => nowMs,
  });

  try {
    orchestrator.start();

    // Create a brand-new workspace AFTER orchestrator started
    const newWs = await registry.create({ name: "定时工作区" });
    const newRuntime = runtimeFor(newWs.id);

    const task = await newRuntime.schedules.create(
      {
        name: "每日9点巡检",
        prompt: "打开示例站点并汇总数据",
        schedule: { kind: "daily", time: "09:00" },
        timezone: "Asia/Shanghai",
      },
      nowMs,
    );
    assert.equal(task.nextRunAt, "2026-05-01T01:00:00.000Z");

    // Advance clock to 09:00 Asia/Shanghai (01:00 UTC) and tick
    nowMs = Date.parse("2026-05-01T01:00:00.000Z");
    const tickResult = await scheduler.tick();
    assert.equal(tickResult.triggered.length, 1);
    const runId = tickResult.triggered[0]?.runId;
    assert.ok(runId);

    // LocalOrchestrator picks up the outbox row from the newly created workspace and executes it
    await waitUntil(() => executedRuns.includes(runId) && orchestrator.activeCount === 0);

    // Next scheduler tick reconciles the completed run back onto the ScheduledTask
    nowMs = Date.parse("2026-05-01T01:01:00.000Z");
    const reconcile = await scheduler.tick();
    assert.equal(reconcile.reconciled, 1);

    const finalTask = await newRuntime.schedules.get(task.id, nowMs);
    assert.ok(finalTask);
    assert.equal(finalTask.lastStatus, "completed");
    assert.equal(finalTask.lastError, null);
    assert.equal(finalTask.nextRunAt, "2026-05-02T01:00:00.000Z");
    assert.equal(finalTask.recentRuns[0]?.summary, "自动执行完成: 打开示例站点并汇总数据");
  } finally {
    await scheduler.stop();
    await orchestrator.stop();
    await store.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
