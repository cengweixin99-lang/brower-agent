import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  type ActionBinding,
  type BrowserControl,
  type Execution,
  RuntimeError,
} from "@pba/contracts/workbench";
import { Runtime } from "@pba/runtime";
import { createWorkbenchStore, SqliteWorkbenchStore } from "./index.ts";

function makeTarget() {
  return {
    observationId: randomUUID(),
    documentId: randomUUID(),
    frameId: randomUUID(),
    elementId: "btn-submit-1",
  };
}

function makeBinding(profileId: string, documentId: string): ActionBinding {
  return {
    url: "https://example.com/checkout",
    profileId,
    documentId,
    fingerprint: "fp-click-submit-1",
    label: "Submit order",
    preview: "Click Submit order",
  };
}

test("Runtime runs full profile, conversation, message, approval, handoff/resume, and finish flow on in-memory SQLite", async () => {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  await store.initialize(); // idempotent

  const workspaceId = randomUUID();
  const runtime = new Runtime(store, workspaceId, randomUUID);
  const appliedModes: BrowserControl[] = [];
  const apply = async (_execution: Execution, mode: BrowserControl): Promise<void> => {
    appliedModes.push(mode);
  };

  try {
    // 1. Profile creation + idempotent command deduplication + conflict/version checks
    const profileCmd = randomUUID();
    const profileId = await runtime.createProfile(
      { commandId: profileCmd, expectedVersion: 0 },
      "Local User",
    );
    const replayedProfileId = await runtime.createProfile(
      { commandId: profileCmd, expectedVersion: 0 },
      "Local User",
    );
    assert.equal(replayedProfileId, profileId);

    await assert.rejects(
      runtime.createProfile({ commandId: profileCmd, expectedVersion: 0 }, "Different Name"),
      (error: unknown) => error instanceof RuntimeError && error.message === "command_conflict",
    );
    await assert.rejects(
      runtime.createProfile({ commandId: randomUUID(), expectedVersion: 1 }, "Bad Version"),
      (error: unknown) => error instanceof RuntimeError && error.message === "version_conflict",
    );

    const profiles = await runtime.profiles();
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.name, "Local User");

    // 2. Conversation creation + version check
    const conversationId = await runtime.createConversation(
      { commandId: randomUUID(), expectedVersion: 0 },
      profileId,
      "Checkout Task",
    );
    let view = await runtime.view(conversationId);
    assert.equal(view.conversation.version, 1);
    assert.equal(view.profile.id, profileId);
    assert.equal(view.lease.state, "idle");

    await assert.rejects(
      runtime.renameConversation(
        conversationId,
        { commandId: randomUUID(), expectedVersion: 99 },
        "Stale Rename",
      ),
      (error: unknown) => error instanceof RuntimeError && error.message === "version_conflict",
    );

    // 3. Message creates queued Run + outbox record
    const runId = await runtime.message(
      conversationId,
      { commandId: randomUUID(), expectedVersion: view.conversation.version },
      "Open example.com and click the submit button",
    );
    const pendingOutbox = await runtime.pending();
    assert.equal(pendingOutbox.length, 1);
    assert.equal(pendingOutbox[0]?.runId, runId);
    assert.equal(pendingOutbox[0]?.delivered, false);

    await runtime.delivered(runId);
    assert.deepEqual(await runtime.pending(), []);

    // 4. Start run, save page state and checkpoint
    const started = await runtime.start(runId);
    assert.ok(started);
    assert.equal(started.run.status, "running");
    assert.equal(started.lease.state, "agent");
    assert.equal(started.lease.epoch, 1);

    await runtime.savePage(runId, started.lease.epoch, "https://example.com/checkout", "Checkout");
    await runtime.checkpoint(runId, started.lease.epoch, [
      { role: "user", content: "Open example.com and click the submit button" },
    ]);

    // 5. Approval flow: prepare -> admit(confirm) -> suspended(approval) -> decide(approved) -> start -> dispatch -> settle
    const target = makeTarget();
    const binding = makeBinding(profileId, target.documentId);
    const prepared = await runtime.prepareAction(runId, started.lease.epoch, "tool-call-1", {
      type: "click",
      target,
    });
    assert.equal(prepared.phase, "prepared");

    const admitted = await runtime.permissions.admit(
      prepared.id,
      binding,
      { level: "L2", decision: "confirm", reason: "Requires confirmation before submitting" },
      apply,
    );
    assert.equal(admitted.phase, "awaiting_approval");

    view = await runtime.view(conversationId);
    assert.equal(view.runs[0]?.status, "suspended");
    assert.equal(view.runs[0]?.reason, "approval");
    assert.equal(view.approvals.length, 1);
    const approval = view.approvals[0];
    assert.ok(approval);
    assert.equal(approval.status, "pending");

    await runtime.permissions.decide(
      approval.id,
      { commandId: randomUUID(), expectedVersion: view.conversation.version },
      binding.fingerprint,
      "approved",
    );

    const resumedAfterApproval = await runtime.start(runId);
    assert.ok(resumedAfterApproval);
    assert.equal(resumedAfterApproval.run.status, "running");
    assert.equal(resumedAfterApproval.lease.epoch, 3);

    const rebound = await runtime.permissions.resume(prepared.id, runId, resumedAfterApproval.lease.epoch);
    assert.equal(rebound.epoch, resumedAfterApproval.lease.epoch);
    const valid = await runtime.permissions.validate(prepared.id, binding);
    assert.equal(valid, true);

    const dispatched = await runtime.dispatch(prepared.id);
    assert.equal(dispatched.phase, "dispatching");
    await runtime.settle(prepared.id, "succeeded", "Clicked Submit order");

    view = await runtime.view(conversationId);
    assert.equal(view.actions[0]?.phase, "settled");
    assert.equal(view.actions[0]?.outcome, "succeeded");
    assert.equal(view.runs[0]?.steps, 1);

    // 6. Handoff & Resume control commands + reconciliation
    await runtime.control(
      runId,
      { commandId: randomUUID(), expectedVersion: view.conversation.version },
      "handoff",
    );
    assert.equal(await runtime.reconciliationPending(), true);
    await runtime.reconcileControls(apply);
    assert.equal(await runtime.reconciliationPending(), false);

    view = await runtime.view(conversationId);
    assert.equal(view.runs[0]?.status, "suspended");
    assert.equal(view.runs[0]?.reason, "handoff");
    assert.equal(view.lease.state, "human");
    assert.ok(appliedModes.includes("human"));

    await runtime.control(
      runId,
      { commandId: randomUUID(), expectedVersion: view.conversation.version },
      "resume",
    );
    await runtime.reconcileControls(apply);

    const resumedAfterHandoff = await runtime.start(runId);
    assert.ok(resumedAfterHandoff);
    assert.equal(resumedAfterHandoff.run.status, "running");
    assert.equal(resumedAfterHandoff.lease.state, "agent");

    // 7. Finish run
    await runtime.finish(
      runId,
      resumedAfterHandoff.lease.epoch,
      "completed",
      "Submitted the order successfully.",
      null,
      apply,
    );

    view = await runtime.view(conversationId);
    assert.equal(view.runs[0]?.status, "completed");
    assert.equal(view.runs[0]?.summary, "Submitted the order successfully.");
    assert.equal(view.lease.state, "idle");
    assert.equal(view.messages.length, 2);
    assert.equal(view.messages[0]?.role, "user");
    assert.equal(view.messages[1]?.role, "assistant");
    assert.equal(view.messages[1]?.text, "Submitted the order successfully.");
  } finally {
    await store.close();
  }
});

test("File-backed SQLite store uses WAL mode and reloads full Runtime state across close and reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pba-sqlite-store-"));
  const dbPath = join(dir, "nested", "workbench.sqlite");
  const workspaceId = randomUUID();
  const profileCmd = randomUUID();
  const convCmd = randomUUID();
  const msgCmd = randomUUID();

  let profileId = "";
  let conversationId = "";
  let runId = "";

  try {
    const store1 = new SqliteWorkbenchStore(dbPath);
    try {
      await store1.initialize();
      const journal = store1.db.prepare("PRAGMA journal_mode").get() as
        | { journal_mode?: unknown }
        | undefined;
      const foreignKeys = store1.db.prepare("PRAGMA foreign_keys").get() as
        | { foreign_keys?: unknown }
        | undefined;
      assert.equal(String(journal?.journal_mode).toLowerCase(), "wal");
      assert.equal(foreignKeys?.foreign_keys, 1);

      const runtime1 = new Runtime(store1, workspaceId, randomUUID);
      profileId = await runtime1.createProfile(
        { commandId: profileCmd, expectedVersion: 0 },
        "Persisted User",
      );
      conversationId = await runtime1.createConversation(
        { commandId: convCmd, expectedVersion: 0 },
        profileId,
        "对话 1",
      );
      const initialView = await runtime1.view(conversationId);
      runId = await runtime1.message(
        conversationId,
        { commandId: msgCmd, expectedVersion: initialView.conversation.version },
        "Search local documentation",
      );
      const started = await runtime1.start(runId);
      assert.ok(started);
      await runtime1.savePage(runId, started.lease.epoch, "https://docs.example.com", "Docs");
      await runtime1.checkpoint(runId, started.lease.epoch, [
        { role: "user", content: "Search local documentation" },
      ]);
      const action = await runtime1.prepareAction(runId, started.lease.epoch, "nav-1", {
        type: "navigate",
        url: "https://docs.example.com",
      });
      await runtime1.permissions.admit(
        action.id,
        makeBinding(profileId, randomUUID()),
        { level: "L0", decision: "allow", reason: "Read-only navigation" },
        async () => {},
      );
      await runtime1.dispatch(action.id);
      await runtime1.settle(action.id, "succeeded", "Loaded Docs");
    } finally {
      await store1.close();
      await store1.close(); // idempotent close
    }

    // Reopen from disk in a fresh store + Runtime instance
    const store2 = new SqliteWorkbenchStore(dbPath);
    try {
      await store2.initialize();
      const runtime2 = new Runtime(store2, workspaceId, randomUUID);

      const profiles = await runtime2.profiles();
      assert.equal(profiles.length, 1);
      assert.equal(profiles[0]?.id, profileId);
      assert.equal(profiles[0]?.name, "Persisted User");

      const conversations = await runtime2.conversations();
      assert.equal(conversations.length, 1);
      assert.equal(conversations[0]?.id, conversationId);

      const view = await runtime2.view(conversationId);
      assert.equal(view.browser.url, "https://docs.example.com");
      assert.equal(view.browser.title, "Docs");
      assert.equal(view.runs.length, 1);
      assert.equal(view.runs[0]?.id, runId);
      assert.equal(view.runs[0]?.status, "running");
      assert.equal(view.runs[0]?.steps, 1);
      assert.equal(view.actions.length, 1);
      assert.equal(view.actions[0]?.outcome, "succeeded");
      assert.equal(view.messages.length, 1);
      assert.equal(view.messages[0]?.text, "Search local documentation");

      const pending = await runtime2.pending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.runId, runId);

      const ctx = await runtime2.context(runId);
      assert.deepEqual(ctx.instructions, ["Search local documentation"]);
      assert.equal(ctx.actions.length, 1);
      assert.equal(ctx.actions[0]?.result, "Loaded Docs");

      // Idempotent command replay survives restart without duplicating records
      const replayedMsg = await runtime2.message(
        conversationId,
        { commandId: msgCmd, expectedVersion: 1 },
        "Search local documentation",
      );
      assert.equal(replayedMsg, runId);
      assert.equal((await runtime2.view(conversationId)).messages.length, 1);
    } finally {
      await store2.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SqliteWorkbenchStore enforces atomic rollbacks, nested savepoints, concurrency, workspace isolation, and FK/schema integrity", async () => {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  const wsA = randomUUID();
  const wsB = randomUUID();

  try {
    // 1. Atomic rollback on top-level failure
    const rolledBackId = randomUUID();
    await assert.rejects(
      store.transaction(wsA, async (tx) => {
        await tx.put("profiles", { id: rolledBackId, workspaceId: wsA, name: "Should Roll Back" });
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.deepEqual(await store.transaction(wsA, (tx) => tx.list("profiles")), []);

    // 2. Nested savepoint: inner error rolls back only inner writes; outer still commits
    const outerId = randomUUID();
    const innerFailedId = randomUUID();
    const innerOkId = randomUUID();
    await store.transaction(wsA, async (outerTx) => {
      await outerTx.put("profiles", { id: outerId, workspaceId: wsA, name: "Outer" });

      await assert.rejects(
        store.transaction(wsA, async (innerTx) => {
          await innerTx.put("profiles", { id: innerFailedId, workspaceId: wsA, name: "Inner Fail" });
          throw new Error("inner_boom");
        }),
        /inner_boom/,
      );

      await store.transaction(wsA, async (innerTx) => {
        await innerTx.put("profiles", { id: innerOkId, workspaceId: wsA, name: "Inner OK" });
      });
    });

    const afterNested = await store.transaction(wsA, (tx) => tx.list("profiles"));
    assert.deepEqual(
      afterNested.map((p) => p.name),
      ["Outer", "Inner OK"],
    );

    // 3. Outer rollback also reverts committed inner savepoints
    const outerRollbackId = randomUUID();
    const innerCommittedThenRolledBackId = randomUUID();
    await assert.rejects(
      store.transaction(wsA, async (outerTx) => {
        await outerTx.put("profiles", { id: outerRollbackId, workspaceId: wsA, name: "Outer Rollback" });
        await store.transaction(wsA, async (innerTx) => {
          await innerTx.put("profiles", {
            id: innerCommittedThenRolledBackId,
            workspaceId: wsA,
            name: "Inner Released",
          });
        });
        throw new Error("outer_abort");
      }),
      /outer_abort/,
    );
    const afterOuterRollback = await store.transaction(wsA, (tx) => tx.list("profiles"));
    assert.deepEqual(
      afterOuterRollback.map((p) => p.name),
      ["Outer", "Inner OK"],
    );

    // 4. Concurrent top-level transactions serialize cleanly across async awaits
    const concurrentIds = Array.from({ length: 6 }, () => randomUUID());
    await Promise.all(
      concurrentIds.map((id, index) =>
        store.transaction(wsB, async (tx) => {
          await new Promise((resolve) => setTimeout(resolve, (6 - index) * 5));
          await tx.put("profiles", { id, workspaceId: wsB, name: `Worker ${index}` });
        }),
      ),
    );
    const wsBProfiles = await store.transaction(wsB, (tx) => tx.list("profiles"));
    assert.equal(wsBProfiles.length, 6);

    // 5. Workspace isolation and mismatch guard
    const wsAProfiles = await store.transaction(wsA, (tx) => tx.list("profiles"));
    assert.equal(wsAProfiles.length, 2);
    await assert.rejects(
      store.transaction(wsA, async (tx) => {
        await tx.put("profiles", { id: randomUUID(), workspaceId: wsB, name: "Wrong WS" });
      }),
      (error: unknown) =>
        error instanceof RuntimeError && error.message === "workspace_mismatch" && error.statusCode === 403,
    );

    // 6. Deferred FK enforcement rejects dangling reference at commit and cleans up transaction state
    await assert.rejects(
      store.transaction(wsA, async (tx) => {
        await tx.put("sessions", {
          id: randomUUID(),
          workspaceId: wsA,
          profileId: randomUUID(), // non-existent profile
          url: "about:blank",
          title: "Broken",
          state: "open",
          instanceId: null,
          recovery: "none",
          notice: null,
        });
      }),
      /FOREIGN KEY constraint failed/,
    );
    assert.equal(store.db.isTransaction, false);
    assert.deepEqual(await store.transaction(wsA, (tx) => tx.list("sessions")), []);
  } finally {
    await store.close();
  }

  // 7. Non-workbench database refusal guard
  const dir = await mkdtemp(join(tmpdir(), "pba-sqlite-nonwb-"));
  const foreignDbPath = join(dir, "other.sqlite");
  try {
    const raw = new DatabaseSync(foreignDbPath);
    raw.exec("CREATE TABLE unrelated(id INTEGER PRIMARY KEY);");
    raw.close();

    const guarded = new SqliteWorkbenchStore(foreignDbPath);
    try {
      await assert.rejects(guarded.initialize(), /Refusing to initialize a non-workbench schema/);
    } finally {
      await guarded.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createWorkbenchStore selects SqliteWorkbenchStore when PBA_STORAGE_ENGINE=sqlite", async () => {
  const store = createWorkbenchStore({
    PBA_STORAGE_ENGINE: "sqlite",
    PBA_SQLITE_PATH: ":memory:",
  });
  assert.ok(store instanceof SqliteWorkbenchStore);
  assert.equal(store.filePath, ":memory:");
  await store.initialize();
  try {
    const runtime = new Runtime(store, randomUUID(), randomUUID);
    const profileId = await runtime.createProfile(
      { commandId: randomUUID(), expectedVersion: 0 },
      "Factory User",
    );
    const profiles = await runtime.profiles();
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.id, profileId);
  } finally {
    await store.close();
  }
});

test("archived or resolved orphan quarantined leases never deadlock new conversations on the same profile", async () => {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  try {
    const runtime = new Runtime(store, randomUUID(), randomUUID);
    const profileId = await runtime.createProfile(
      { commandId: randomUUID(), expectedVersion: 0 },
      "默认身份",
    );
    const oldConv = await runtime.createConversation(
      { commandId: randomUUID(), expectedVersion: 0 },
      profileId,
      "对话 8",
    );
    const oldView0 = await runtime.view(oldConv);
    const oldRun = await runtime.message(
      oldConv,
      { commandId: randomUUID(), expectedVersion: oldView0.conversation.version },
      "搜一下资料",
    );
    const started = await runtime.start(oldRun);
    assert.ok(started);
    const action = await runtime.prepareAction(oldRun, started.lease.epoch, "search-1", {
      type: "click",
      target: {
        observationId: randomUUID(),
        documentId: randomUUID(),
        frameId: randomUUID(),
        elementId: randomUUID(),
      },
    });
    await runtime.permissions.admit(
      action.id,
      makeBinding(profileId, randomUUID()),
      { level: "L0", decision: "allow", reason: "Search click" },
      async () => {},
    );
    await runtime.dispatch(action.id);
    await runtime.settle(action.id, "unknown", "search_results_unverified");
    await runtime.finish(oldRun, started.lease.epoch, "failed", "", "search_unverified", async () => {});
    const afterFinish = await runtime.view(oldConv);
    await runtime.stop(oldRun, {
      commandId: randomUUID(),
      expectedVersion: afterFinish.conversation.version,
    });
    await runtime.reconcileControls(async () => {});
    const quarantinedView = await runtime.view(oldConv);
    assert.equal(quarantinedView.lease.state, "quarantined");
    assert.equal(quarantinedView.runs[0]?.status, "stopped");

    // Simulate recovery clearing lease.runId while keeping lease.state="quarantined" (orphan quarantine)
    await store.transaction(runtime.workspaceId, async (tx) => {
      const lease = await tx.get("leases", quarantinedView.browser.id);
      assert.ok(lease);
      lease.runId = null;
      await tx.put("leases", lease);
    });

    // A quarantined conversation must NOT block a sibling conversation on the same profile!
    const newConv = await runtime.createConversation(
      { commandId: randomUUID(), expectedVersion: 0 },
      profileId,
      "新对话",
    );
    const newView0 = await runtime.view(newConv);
    const newRun = await runtime.message(
      newConv,
      { commandId: randomUUID(), expectedVersion: newView0.conversation.version },
      "找一下资料",
    );
    assert.equal((await runtime.view(newConv)).blockingConversation, null);
    const startedNew = await runtime.start(newRun);
    assert.ok(
      startedNew,
      "sibling conversation must run concurrently without being blocked by quarantined oldConv",
    );

    // Resolving the unknown action immediately unlocks the orphan quarantined lease (even with runId=null)
    await runtime.permissions.resolve(
      action.id,
      { commandId: randomUUID(), expectedVersion: quarantinedView.conversation.version },
      "not_occurred",
      "已核实未发生",
    );
    assert.equal((await runtime.view(oldConv)).lease.state, "idle");

    // Also verify archiving an already-quarantined conversation releases its lease to idle
    await store.transaction(runtime.workspaceId, async (tx) => {
      const lease = await tx.get("leases", quarantinedView.browser.id);
      assert.ok(lease);
      lease.state = "quarantined";
      await tx.put("leases", lease);
    });
    const beforeArchive = await runtime.view(oldConv);
    await runtime.archiveConversation(
      oldConv,
      { commandId: randomUUID(), expectedVersion: beforeArchive.conversation.version },
      true,
    );
    assert.equal((await runtime.view(oldConv)).lease.state, "idle");
  } finally {
    await store.close();
  }
});

test("Runtime runs multiple distinct conversations concurrently up to maxConcurrentRuns and projects live status", async () => {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  try {
    const runtime = new Runtime(store, randomUUID(), randomUUID, 2);
    const profileId = await runtime.createProfile(
      { commandId: randomUUID(), expectedVersion: 0 },
      "并发身份",
    );
    const mk = async (title: string, prompt: string) => {
      const convId = await runtime.createConversation(
        { commandId: randomUUID(), expectedVersion: 0 },
        profileId,
        title,
      );
      const v = await runtime.view(convId);
      const runId = await runtime.message(
        convId,
        { commandId: randomUUID(), expectedVersion: v.conversation.version },
        prompt,
      );
      return { convId, runId };
    };
    const c1 = await mk("会话 A", "任务 A");
    const c2 = await mk("会话 B", "任务 B");
    const c3 = await mk("会话 C", "任务 C");

    // First 2 conversations start and execute in parallel
    const e1 = await runtime.start(c1.runId);
    const e2 = await runtime.start(c2.runId);
    assert.ok(e1);
    assert.ok(e2);
    assert.equal((await runtime.view(c1.convId)).lease.state, "agent");
    assert.equal((await runtime.view(c2.convId)).lease.state, "agent");

    // 3rd conversation queues because concurrency cap = 2, surfacing blockingConversation
    assert.equal(await runtime.start(c3.runId), null);
    const v3 = await runtime.view(c3.convId);
    assert.equal(v3.blockingConversation?.state, "agent");

    // Sidebar list projects live activeStatus for every conversation
    const listed = await runtime.conversations();
    assert.equal(listed.find((c) => c.id === c1.convId)?.activeStatus, "running");
    assert.equal(listed.find((c) => c.id === c2.convId)?.activeStatus, "running");
    assert.equal(listed.find((c) => c.id === c3.convId)?.activeStatus, "queued");

    // As soon as c1 finishes, c3 immediately acquires a slot while c2 is still running
    await runtime.finish(c1.runId, e1.lease.epoch, "completed", "完成 A", null, async () => {});
    const e3 = await runtime.start(c3.runId);
    assert.ok(e3, "3rd conversation must start immediately when a slot frees");
    const listedAfter = await runtime.conversations();
    assert.equal(listedAfter.find((c) => c.id === c1.convId)?.activeStatus, "completed");
    assert.equal(listedAfter.find((c) => c.id === c2.convId)?.activeStatus, "running");
    assert.equal(listedAfter.find((c) => c.id === c3.convId)?.activeStatus, "running");
  } finally {
    await store.close();
  }
});
