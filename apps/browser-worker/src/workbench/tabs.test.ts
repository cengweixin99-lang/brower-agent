import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_MAX_TABS_PER_SESSION, type PageState, type ToolReceipt } from "@pba/contracts/workbench";
import { SqliteWorkbenchStore } from "@pba/persistence/workbench";
import { Runtime } from "@pba/runtime";
import { WorkspacePages } from "./pages.ts";
import { gatewayServer } from "./server.ts";

test("gateway multi-tab tools enforce 5-tab cap, deduplicate URLs, switch/close cleanly, and never quarantine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pba-tabs-"));
  const fixture = createServer((req, res) => {
    const id = req.url ?? "/";
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Page ${id}</title><body><h1>Content ${id}</h1></body>`);
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const address = fixture.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  const store = new SqliteWorkbenchStore(join(dir, "wb.sqlite"));
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const pages = new WorkspacePages(join(dir, "profiles"), [origin], [], [], [], [], `${origin}/tab-1`);
  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  const gwUrl = await server.listen({ host: "127.0.0.1", port: 0 });

  async function call<T>(path: string, body: unknown): Promise<{ status: number; json: T }> {
    const response = await fetch(`${gwUrl}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json()) as T };
  }

  try {
    const profileId = await runtime.createProfile({ commandId: randomUUID(), expectedVersion: 0 }, "tabs");
    const convId = await runtime.createConversation(
      { commandId: randomUUID(), expectedVersion: 0 },
      profileId,
      "Multi-tab test",
    );
    const v0 = await runtime.view(convId);
    const runId = await runtime.message(
      convId,
      { commandId: randomUUID(), expectedVersion: v0.conversation.version },
      "Compare multiple pages",
    );
    const execution = await runtime.start(runId);
    assert.ok(execution);
    const epoch = execution.run.epoch;

    assert.equal((await call("/acquire", { runId, epoch })).status, 200);
    const obs1 = await call<PageState>("/observe", { runId, epoch });
    assert.equal(obs1.status, 200);
    assert.equal(obs1.json.tabs?.length, 1);
    const tab1Id = obs1.json.tabs?.[0]?.id;
    assert.ok(tab1Id);
    assert.equal(obs1.json.tabs?.[0]?.active, true);

    // Disallowed origin must be rejected before preparing an action.
    const blockedOrigin = await call<{ error: string }>("/action", {
      runId,
      epoch,
      toolCallId: "tc-blocked",
      action: { type: "open_tab", url: "https://disallowed.invalid/secret" },
    });
    assert.equal(blockedOrigin.status, 403);
    assert.equal(blockedOrigin.json.error, "origin_not_authorized");

    // Open Tab 2.
    const open2 = await call<ToolReceipt>("/action", {
      runId,
      epoch,
      toolCallId: "tc-open-2",
      action: { type: "open_tab", url: `${origin}/tab-2` },
    });
    assert.equal(open2.status, 200);
    assert.equal(open2.json.isError, false);
    const open2Payload = JSON.parse(open2.json.result) as {
      kind: string;
      reused: boolean;
      activeTabId: string;
      tabs: { id: string; url: string; active: boolean }[];
    };
    assert.equal(open2Payload.kind, "tab_state");
    assert.equal(open2Payload.reused, false);
    assert.equal(open2Payload.tabs.length, 2);
    const tab2Id = open2Payload.activeTabId;
    assert.notEqual(tab2Id, tab1Id);
    assert.equal((await runtime.getExecution(runId)).session.instanceId, tab2Id);

    // Duplicate URL (with hash + trailing slash) reuses existing Tab 2 instead of opening Tab 3.
    const dup = await call<ToolReceipt>("/action", {
      runId,
      epoch,
      toolCallId: "tc-dup-2",
      action: { type: "open_tab", url: `${origin}/tab-2/#section` },
    });
    assert.equal(dup.json.isError, false);
    const dupPayload = JSON.parse(dup.json.result) as {
      reused: boolean;
      activeTabId: string;
      tabs: unknown[];
    };
    assert.equal(dupPayload.reused, true);
    assert.equal(dupPayload.activeTabId, tab2Id);
    assert.equal(dupPayload.tabs.length, 2);

    // Open up to the 5-tab cap (tabs 3, 4, 5).
    for (let i = 3; i <= AGENT_MAX_TABS_PER_SESSION; i++) {
      const opened = await call<ToolReceipt>("/action", {
        runId,
        epoch,
        toolCallId: `tc-open-${i}`,
        action: { type: "open_tab", url: `${origin}/tab-${i}` },
      });
      assert.equal(opened.json.isError, false);
    }

    // 6th unique URL hits tab_limit_reached cleanly WITHOUT quarantining the run.
    const overCap = await call<ToolReceipt>("/action", {
      runId,
      epoch,
      toolCallId: "tc-open-6",
      action: { type: "open_tab", url: `${origin}/tab-6` },
    });
    assert.equal(overCap.json.state, "done");
    assert.equal(overCap.json.isError, true);
    assert.equal(JSON.parse(overCap.json.result).reason, "tab_limit_reached");
    assert.equal((await runtime.view(convId)).lease.state, "agent");

    // Duplicate URL still succeeds even when already at 5 tabs.
    const reuseAtCap = await call<ToolReceipt>("/action", {
      runId,
      epoch,
      toolCallId: "tc-reuse-1",
      action: { type: "open_tab", url: `${origin}/tab-1` },
    });
    assert.equal(reuseAtCap.json.isError, false);
    assert.equal(JSON.parse(reuseAtCap.json.result).reused, true);
    assert.equal(JSON.parse(reuseAtCap.json.result).activeTabId, tab1Id);

    // Switch back to Tab 2 and verify /observe reflects Tab 2 content and active flag.
    const sw2 = await call<ToolReceipt>("/action", {
      runId,
      epoch,
      toolCallId: "tc-switch-2",
      action: { type: "switch_tab", tabId: tab2Id },
    });
    assert.equal(sw2.json.isError, false);
    const obs2 = await call<PageState>("/observe", { runId, epoch });
    assert.match(obs2.json.text, /Content \/tab-2/);
    assert.equal(obs2.json.tabs?.find((t) => t.id === tab2Id)?.active, true);
    assert.equal(obs2.json.tabs?.length, 5);

    // Close active Tab 2 and all other extra tabs down to 1.
    const close2 = await call<ToolReceipt>("/action", {
      runId,
      epoch,
      toolCallId: "tc-close-2",
      action: { type: "close_tab", tabId: tab2Id },
    });
    assert.equal(close2.json.isError, false);
    const remainingTabs = (JSON.parse(close2.json.result) as { tabs: { id: string }[] }).tabs;
    assert.equal(remainingTabs.length, 4);

    for (const extra of remainingTabs.slice(1)) {
      const closed = await call<ToolReceipt>("/action", {
        runId,
        epoch,
        toolCallId: `tc-close-${extra.id}`,
        action: { type: "close_tab", tabId: extra.id },
      });
      assert.equal(closed.json.isError, false);
    }

    // Attempting to close the last remaining tab fails cleanly without quarantining.
    const lastTabId = remainingTabs[0]?.id;
    assert.ok(lastTabId);
    const closeLast = await call<ToolReceipt>("/action", {
      runId,
      epoch,
      toolCallId: "tc-close-last",
      action: { type: "close_tab", tabId: lastTabId },
    });
    assert.equal(closeLast.json.state, "done");
    assert.equal(closeLast.json.isError, true);
    assert.equal(JSON.parse(closeLast.json.result).reason, "cannot_close_last_tab");
    assert.equal((await runtime.view(convId)).lease.state, "agent");
  } finally {
    await server.close();
    await pages.close();
    await store.close();
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
