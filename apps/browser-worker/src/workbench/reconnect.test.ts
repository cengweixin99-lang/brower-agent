import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Page, WorkspacePage } from "@pba/browser/workbench";
import type { BrowserSession } from "@pba/contracts/workbench";
import { SqliteWorkbenchStore } from "@pba/persistence/workbench";
import { Runtime } from "@pba/runtime";
import { type RestoreOptions, type RestoreOutcome, WorkspacePages } from "./pages.ts";
import { Reconnect } from "./reconnect.ts";
import { gatewayServer } from "./server.ts";

interface MockPageHandle {
  page: Page;
  closeNow: () => void;
  gotoCalls: string[];
  setGotoError: (error: Error | null) => void;
}

function createMockPage(initialUrl = "https://example.com/jobs", initialTitle = "Jobs"): MockPageHandle {
  let closed = false;
  let currentUrl = initialUrl;
  let gotoError: Error | null = null;
  const gotoCalls: string[] = [];
  const listeners = new Map<string, Set<() => void>>();

  const page = {
    isClosed: () => closed,
    url: () => currentUrl,
    title: async () => initialTitle,
    route: async () => {},
    goto: async (url: string) => {
      gotoCalls.push(url);
      if (gotoError) throw gotoError;
      currentUrl = url;
      return null;
    },
    close: async () => {
      closeNow();
    },
    on: (event: string, listener: () => void) => {
      const set = listeners.get(event) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(event, set);
      return page;
    },
    once: (event: string, listener: () => void) => {
      const wrapped = () => {
        listeners.get(event)?.delete(wrapped);
        listener();
      };
      const set = listeners.get(event) ?? new Set<() => void>();
      set.add(wrapped);
      listeners.set(event, set);
      return page;
    },
  } as unknown as Page;

  function closeNow() {
    if (closed) return;
    closed = true;
    for (const listener of listeners.get("close") ?? []) listener();
  }

  return {
    page,
    closeNow,
    gotoCalls,
    setGotoError: (error) => {
      gotoError = error;
    },
  };
}

function createMockWorkspacePage(page: Page): WorkspacePage {
  return { page } as unknown as WorkspacePage;
}

async function createRuntimeWithSession() {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const profileId = await runtime.createProfile({ commandId: randomUUID(), expectedVersion: 0 }, "test");
  const conversationId = await runtime.createConversation(
    { commandId: randomUUID(), expectedVersion: 0 },
    profileId,
    "Reconnect test",
  );
  const view = await runtime.view(conversationId);
  return { store, runtime, profileId, conversationId, sessionId: view.browser.id };
}

test("background sync enforces failedBackoff even for active sessions and evicts dead handles; explicit focus bypasses backoff", async (t) => {
  const { store, runtime, conversationId, sessionId } = await createRuntimeWithSession();
  try {
    const v0 = await runtime.view(conversationId);
    const runId = await runtime.message(
      conversationId,
      { commandId: randomUUID(), expectedVersion: v0.conversation.version },
      "Search jobs",
    );
    await runtime.start(runId);

    const pages = new WorkspacePages(".data", ["https://example.com"]);
    t.mock.method(pages, "connect", async () => {});
    t.mock.method(pages, "persist", async () => {});
    t.mock.method(pages, "controlSession", async () => {});

    // Seed an existing closed handle to ensure it is evicted and does not bypass backoff.
    const stale = createMockPage();
    stale.closeNow();
    pages.pages.set(sessionId, createMockWorkspacePage(stale.page));
    pages.instances.set(sessionId, randomUUID());

    let restoreCalls = 0;
    let shouldFail = true;
    t.mock.method(pages, "restore", async (session: BrowserSession) => {
      restoreCalls++;
      if (shouldFail) throw new Error("transient_restore_failure");
      const mock = createMockPage();
      const ws = createMockWorkspacePage(mock.page);
      const instanceId = randomUUID();
      pages.pages.set(session.id, ws);
      pages.instances.set(session.id, instanceId);
      return { page: ws, instanceId, outcome: "recreated" as RestoreOutcome };
    });

    let now = 100_000;
    const reconnect = new Reconnect(
      runtime,
      pages,
      () => false,
      (_id, work) => work(),
      () => now,
    );

    // Attempt 1 fails -> sets 10s backoff and evicts dead handle.
    await reconnect.sync();
    assert.equal(restoreCalls, 1);
    assert.equal(pages.pages.has(sessionId), false);
    assert.equal(pages.instances.has(sessionId), false);

    // 2s later: background sync must respect 10s backoff even though run is still active (suspended).
    now += 2_000;
    await reconnect.sync();
    assert.equal(restoreCalls, 1);

    // Explicit focusSessionId bypasses backoff immediately.
    shouldFail = false;
    await reconnect.sync(sessionId);
    assert.equal(restoreCalls, 2);
    assert.equal(pages.pages.has(sessionId), true);
  } finally {
    await store.close();
  }
});

test("pages.healthy evicts closed handles and sync skips archived sessions after eviction", async (t) => {
  const { store, runtime, conversationId, sessionId } = await createRuntimeWithSession();
  try {
    const v0 = await runtime.view(conversationId);
    await runtime.archiveConversation(conversationId, {
      commandId: randomUUID(),
      expectedVersion: v0.conversation.version,
    });

    const pages = new WorkspacePages(".data", ["https://example.com"]);
    t.mock.method(pages, "connect", async () => {});
    t.mock.method(pages, "persist", async () => {});

    const dead = createMockPage();
    dead.closeNow();
    pages.pages.set(sessionId, createMockWorkspacePage(dead.page));
    pages.instances.set(sessionId, randomUUID());

    assert.equal(await pages.healthy(sessionId), false);
    assert.equal(pages.pages.has(sessionId), false);
    assert.equal(pages.instances.has(sessionId), false);

    // Re-seed closed handle and verify sync() evicts it upfront and does not restore an archived session.
    pages.pages.set(sessionId, createMockWorkspacePage(dead.page));
    pages.instances.set(sessionId, randomUUID());

    let restoreCalls = 0;
    t.mock.method(pages, "restore", async () => {
      restoreCalls++;
      throw new Error("should_not_restore_archived");
    });

    const reconnect = new Reconnect(runtime, pages);
    await reconnect.sync();
    assert.equal(restoreCalls, 0);
    assert.equal(pages.pages.has(sessionId), false);
    assert.equal(pages.instances.has(sessionId), false);
  } finally {
    await store.close();
  }
});

test("recreate circuit-breaker halts rapid recreate loops, applies exponential backoff, and passes skipNavigate", async (t) => {
  const { store, runtime, sessionId } = await createRuntimeWithSession();
  try {
    // Seed session as already having an instanceId so each replacement counts as "recreated".
    const initialLease = await runtime.tx((tx) => tx.get("leases", sessionId));
    assert.ok(initialLease);
    await runtime.recovery.connected(
      sessionId,
      initialLease.epoch,
      randomUUID(),
      "https://example.com/boss",
      "Boss",
    );

    const pages = new WorkspacePages(".data", ["https://example.com"]);
    t.mock.method(pages, "connect", async () => {});
    t.mock.method(pages, "persist", async () => {});
    t.mock.method(pages, "controlSession", async () => {});

    const restoreOptionsSeen: (RestoreOptions | undefined)[] = [];
    const holder: { activeMock: MockPageHandle | null } = { activeMock: null };
    t.mock.method(pages, "restore", async (session: BrowserSession, options?: RestoreOptions) => {
      restoreOptionsSeen.push(options);
      const mock = createMockPage(options?.skipNavigate ? "about:blank" : session.url);
      holder.activeMock = mock;
      const ws = createMockWorkspacePage(mock.page);
      const instanceId = randomUUID();
      pages.pages.set(session.id, ws);
      pages.instances.set(session.id, instanceId);
      return { page: ws, instanceId, outcome: "recreated" as RestoreOutcome };
    });

    let now = 1_000_000;
    const reconnect = new Reconnect(
      runtime,
      pages,
      () => false,
      (_id, work) => work(),
      () => now,
    );

    // Recreate #1 at t=0.
    await reconnect.sync();
    assert.equal(restoreOptionsSeen.length, 1);
    assert.equal(restoreOptionsSeen[0]?.skipNavigate, undefined);

    // Brief healthy tick at t=+1s must NOT clear recreateHistory within the 60s window!
    now += 1_000;
    await reconnect.sync();
    assert.equal(restoreOptionsSeen.length, 1);

    // Page closes itself at t=+3s -> Recreate #2.
    holder.activeMock?.closeNow();
    now += 2_000;
    await reconnect.sync();
    assert.equal(restoreOptionsSeen.length, 2);
    assert.equal(restoreOptionsSeen[1]?.skipNavigate, undefined);

    // Page closes itself at t=+6s -> Recreate #3 -> trips circuit breaker (15s backoff)!
    holder.activeMock?.closeNow();
    now += 3_000;
    await reconnect.sync();
    assert.equal(restoreOptionsSeen.length, 3);
    assert.equal(restoreOptionsSeen[2]?.skipNavigate, undefined);

    // Even if page closes again immediately, background sync must NOT hammer during 15s backoff.
    holder.activeMock?.closeNow();
    now += 2_000;
    await reconnect.sync();
    now += 10_000;
    await reconnect.sync();
    assert.equal(restoreOptionsSeen.length, 3);

    // Once 15s backoff expires -> Recreate #4 runs WITH skipNavigate: true and sets 30s backoff.
    now += 4_000; // total +16s since Recreate #3
    await reconnect.sync();
    assert.equal(restoreOptionsSeen.length, 4);
    assert.equal(restoreOptionsSeen[3]?.skipNavigate, true);

    // During 30s backoff, even if page closes again, sync skips it.
    holder.activeMock?.closeNow();
    now += 20_000;
    await reconnect.sync();
    assert.equal(restoreOptionsSeen.length, 4);
  } finally {
    await store.close();
  }
});

test("WorkspacePages.restore tolerates slow/failed goto when page stays open, honors skipNavigate, and rejects if page closes", async (t) => {
  const pages = new WorkspacePages(".data", ["https://example.com"]);
  pages.bridgeFile = "/tmp/fake-bridge.json";
  pages.browser = { isConnected: () => true } as unknown as WorkspacePages["browser"];

  let currentMock = createMockPage("about:blank", "Blank");
  let nextInstanceId = randomUUID();
  t.mock.method(pages, "post", async () => {
    return new Response(JSON.stringify({ targetId: "target-1", instanceId: nextInstanceId }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  t.mock.method(pages, "target", async () => currentMock.page);

  const session: BrowserSession = {
    id: randomUUID(),
    workspaceId: randomUUID(),
    profileId: randomUUID(),
    state: "lost",
    instanceId: randomUUID(),
    url: "https://example.com/slow-page",
    title: "Slow",
    recovery: "reconnecting",
    notice: null,
  };

  // 1. TimeoutError while page stays open -> restore succeeds, binds page, does not throw.
  currentMock.setGotoError(new Error("TimeoutError: page.goto exceeded 10000ms"));
  const first = await pages.restore(session);
  assert.equal(first.outcome, "recreated");
  assert.equal(first.instanceId, nextInstanceId);
  assert.equal(currentMock.gotoCalls.length, 1);
  assert.equal(pages.pages.has(session.id), true);
  assert.equal(pages.instances.get(session.id), nextInstanceId);

  // 2. skipNavigate: true suppresses page.goto completely.
  pages.evict(session.id);
  currentMock = createMockPage("about:blank", "Blank");
  nextInstanceId = randomUUID();
  const second = await pages.restore(session, { skipNavigate: true });
  assert.equal(second.outcome, "recreated");
  assert.equal(currentMock.gotoCalls.length, 0);
  assert.equal(pages.pages.has(session.id), true);

  // 3. Page closes mid-navigation -> restore rethrows and does NOT bind closed page.
  pages.evict(session.id);
  currentMock = createMockPage("about:blank", "Blank");
  nextInstanceId = randomUUID();
  currentMock.page.goto = async () => {
    currentMock.closeNow();
    throw new Error("Target page, context or browser has been closed");
  };
  await assert.rejects(() => pages.restore(session), /closed/);
  assert.equal(pages.pages.has(session.id), false);
  assert.equal(pages.instances.has(session.id), false);
});

test("POST /acquire fast-paths healthy sessions without revoking epoch and recovers cleanly after tab loss", async (t) => {
  const { store, runtime, conversationId, sessionId } = await createRuntimeWithSession();
  const pages = new WorkspacePages(".data", ["https://example.com"]);
  t.mock.method(pages, "connect", async () => {});
  t.mock.method(pages, "persist", async () => {});
  t.mock.method(pages, "control", async () => {});
  t.mock.method(pages, "controlSession", async () => {});

  const holder: { activeMock: MockPageHandle | null } = { activeMock: null };
  let restoreCalls = 0;
  t.mock.method(pages, "restore", async (session: BrowserSession) => {
    restoreCalls++;
    const mock = createMockPage("https://example.com/start", "Start");
    holder.activeMock = mock;
    const ws = createMockWorkspacePage(mock.page);
    const instanceId = randomUUID();
    pages.pages.set(session.id, ws);
    pages.instances.set(session.id, instanceId);
    const outcome: RestoreOutcome = session.instanceId ? "recreated" : "retained";
    return { page: ws, instanceId, outcome };
  });

  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  const acquire = (runId: string, epoch: number) =>
    server.inject({
      method: "POST",
      url: "/acquire",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { runId, epoch },
    });

  try {
    const v0 = await runtime.view(conversationId);
    const runId = await runtime.message(
      conversationId,
      { commandId: randomUUID(), expectedVersion: v0.conversation.version },
      "Open page",
    );
    const exec1 = await runtime.start(runId);
    assert.ok(exec1);

    // 1. Brand-new session (instanceId === null): /acquire attaches without revoking epoch.
    const res1 = await acquire(runId, exec1.run.epoch);
    assert.equal(res1.statusCode, 200);
    assert.equal(restoreCalls, 1);

    // 2. Repeated /acquire while healthy: hits fast-path, zero extra restores, zero revocations.
    const res2 = await acquire(runId, exec1.run.epoch);
    assert.equal(res2.statusCode, 200);
    assert.equal(restoreCalls, 1);
    assert.equal((await runtime.getExecution(runId)).run.epoch, exec1.run.epoch);

    // 3. Tab closes unexpectedly -> /acquire disconnects, restores fresh tab, and fences stale epoch (409).
    holder.activeMock?.closeNow();
    const res3 = await acquire(runId, exec1.run.epoch);
    assert.equal(res3.statusCode, 409);
    assert.equal(JSON.parse(res3.body).error, "execution_revoked");
    assert.equal(restoreCalls, 2);
    assert.equal(pages.pages.has(sessionId), true);

    // 4. User resumes run -> new epoch hits fast-path on already-restored healthy tab and succeeds 200.
    const suspendedView = await runtime.view(conversationId);
    assert.equal(suspendedView.runs.at(-1)?.status, "suspended");
    await runtime.control(
      runId,
      { commandId: randomUUID(), expectedVersion: suspendedView.conversation.version },
      "resume",
    );
    await runtime.reconcileControls(async () => {});
    const exec2 = await runtime.start(runId);
    assert.ok(exec2);
    const res4 = await acquire(runId, exec2.run.epoch);
    assert.equal(res4.statusCode, 200);
    assert.equal(restoreCalls, 2);
  } finally {
    await server.close();
    await store.close();
  }
});
