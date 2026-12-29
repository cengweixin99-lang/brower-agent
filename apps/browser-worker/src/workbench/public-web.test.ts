import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { Page, WorkspacePage } from "@pba/browser/workbench";
import { SqliteWorkbenchStore } from "@pba/persistence/workbench";
import { Runtime } from "@pba/runtime";
import { WorkspacePages } from "./pages.ts";
import { type DnsCacheEntry, diagnosePublicWebUrl, type ResolvedAddress } from "./public-web.ts";
import { gatewayServer } from "./server.ts";

test("diagnosePublicWebUrl allows Clash/Mihomo IPv6 fc00::/18 and IPv4 198.18/15 only when proxyFakeIp=true on hostnames", async () => {
  const allowedWhenProxy: ResolvedAddress[] = [
    { address: "198.18.0.1", family: 4 },
    { address: "198.19.255.254", family: 4 },
    { address: "fc00::1", family: 6 },
    { address: "fc00:3fff:ffff:ffff::1", family: 6 },
  ];
  for (const resolved of allowedWhenProxy) {
    const cache = new Map<string, DnsCacheEntry>();
    const on = await diagnosePublicWebUrl("https://www.zhipin.com/web/geek/job", {
      proxyFakeIp: true,
      lookupHost: async () => [resolved],
      retryDelayMs: 0,
      cache,
    });
    assert.deepEqual(on, { ok: true }, `expected allow with proxyFakeIp=true for ${resolved.address}`);

    // Same fake-IP must be strictly blocked when proxyFakeIp=false (even with shared cache!).
    const off = await diagnosePublicWebUrl("https://www.zhipin.com/web/geek/job", {
      proxyFakeIp: false,
      lookupHost: async () => [resolved],
      retryDelayMs: 0,
      cache,
    });
    assert.deepEqual(
      off,
      { ok: false, reason: "private_ip" },
      `expected block with proxyFakeIp=false for ${resolved.address}`,
    );
  }

  // Strictly outside fc00::/18 or private/loopback/link-local must stay blocked even with proxyFakeIp=true.
  const alwaysBlocked: ResolvedAddress[] = [
    { address: "fc00:4000::1", family: 6 },
    { address: "fd00::1", family: 6 },
    { address: "fe80::1", family: 6 },
    { address: "::1", family: 6 },
    { address: "127.0.0.1", family: 4 },
    { address: "10.0.0.5", family: 4 },
    { address: "192.168.1.1", family: 4 },
  ];
  for (const resolved of alwaysBlocked) {
    const verdict = await diagnosePublicWebUrl("https://evil.example/", {
      proxyFakeIp: true,
      lookupHost: async () => [resolved],
      retryDelayMs: 0,
      cache: new Map(),
    });
    assert.deepEqual(verdict, { ok: false, reason: "private_ip" }, `expected block for ${resolved.address}`);
  }

  // Direct IP literals for fake-IP / private ranges must ALWAYS be blocked even when proxyFakeIp=true.
  for (const literalUrl of [
    "https://[fc00::1]/",
    "https://[fc00:3fff::1]/",
    "https://[fd00::1]/",
    "https://[fe80::1]/",
    "https://[::1]/",
    "https://198.18.0.1/",
    "https://127.0.0.1/",
  ]) {
    const verdict = await diagnosePublicWebUrl(literalUrl, { proxyFakeIp: true, retryDelayMs: 0 });
    assert.deepEqual(
      verdict,
      { ok: false, reason: "ip_literal_private" },
      `expected literal block for ${literalUrl}`,
    );
  }

  // Public IP literal stays allowed.
  assert.deepEqual(await diagnosePublicWebUrl("https://8.8.8.8/", { proxyFakeIp: true }), { ok: true });
});

test("diagnosePublicWebUrl classifies invalid URLs, schemes, ports, and empty DNS cleanly", async () => {
  assert.deepEqual(await diagnosePublicWebUrl("not-a-url"), { ok: false, reason: "invalid_url" });
  assert.deepEqual(await diagnosePublicWebUrl("https://user:pass@8.8.8.8/"), {
    ok: false,
    reason: "invalid_url",
  });
  assert.deepEqual(await diagnosePublicWebUrl("http://8.8.8.8/"), { ok: false, reason: "non_https_scheme" });
  assert.deepEqual(await diagnosePublicWebUrl("about:blank"), { ok: false, reason: "non_https_scheme" });
  assert.deepEqual(await diagnosePublicWebUrl("https://8.8.8.8:8443/"), {
    ok: false,
    reason: "port_blocked",
  });
  assert.deepEqual(await diagnosePublicWebUrl("https://localhost/"), { ok: false, reason: "private_ip" });
  assert.deepEqual(await diagnosePublicWebUrl("https://app.internal/"), { ok: false, reason: "private_ip" });
  assert.deepEqual(
    await diagnosePublicWebUrl("https://missing.example/", {
      lookupHost: async () => [],
      retryDelayMs: 0,
      cache: new Map(),
    }),
    { ok: false, reason: "dns_empty" },
  );
});

test("diagnosePublicWebUrl retries once on transient DNS failure and caches positive lookups with TTL and bound", async () => {
  const cache = new Map<string, DnsCacheEntry>();
  let now = 10_000;
  let calls = 0;

  // First lookup throws transiently, retry succeeds -> cached!
  const first = await diagnosePublicWebUrl("https://www.zhipin.com/", {
    lookupHost: async () => {
      calls++;
      if (calls === 1) throw new Error("EAI_AGAIN");
      return [{ address: "93.184.216.34", family: 4 }];
    },
    now: () => now,
    retryDelayMs: 0,
    cacheTtlMs: 60_000,
    maxCacheEntries: 2,
    cache,
  });
  assert.deepEqual(first, { ok: true });
  assert.equal(calls, 2);

  // Within TTL: hits positive cache without calling lookupHost again.
  now += 30_000;
  const cachedHit = await diagnosePublicWebUrl("https://www.zhipin.com/jobs", {
    lookupHost: async () => {
      calls++;
      return [];
    },
    now: () => now,
    retryDelayMs: 0,
    cacheTtlMs: 60_000,
    maxCacheEntries: 2,
    cache,
  });
  assert.deepEqual(cachedHit, { ok: true });
  assert.equal(calls, 2);

  // After TTL expiry: refreshes via lookupHost.
  now += 31_000;
  const refreshed = await diagnosePublicWebUrl("https://www.zhipin.com/jobs", {
    lookupHost: async () => {
      calls++;
      return [{ address: "93.184.216.34", family: 4 }];
    },
    now: () => now,
    retryDelayMs: 0,
    cacheTtlMs: 60_000,
    maxCacheEntries: 2,
    cache,
  });
  assert.deepEqual(refreshed, { ok: true });
  assert.equal(calls, 3);

  // Failed lookups are never cached.
  let failCalls = 0;
  const failed = await diagnosePublicWebUrl("https://flaky.example/", {
    lookupHost: async () => {
      failCalls++;
      return [];
    },
    now: () => now,
    retryDelayMs: 0,
    cacheTtlMs: 60_000,
    maxCacheEntries: 2,
    cache,
  });
  assert.deepEqual(failed, { ok: false, reason: "dns_empty" });
  assert.equal(failCalls, 2);
  assert.equal(cache.has("flaky.example"), false);

  // Bounded cache eviction (maxCacheEntries: 2): adding 2 new hosts evicts oldest ("www.zhipin.com").
  await diagnosePublicWebUrl("https://a.example/", {
    lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
    now: () => now,
    retryDelayMs: 0,
    cacheTtlMs: 60_000,
    maxCacheEntries: 2,
    cache,
  });
  await diagnosePublicWebUrl("https://b.example/", {
    lookupHost: async () => [{ address: "93.184.216.34", family: 4 }],
    now: () => now,
    retryDelayMs: 0,
    cacheTtlMs: 60_000,
    maxCacheEntries: 2,
    cache,
  });
  assert.equal(cache.size, 2);
  assert.equal(cache.has("www.zhipin.com"), false);
  assert.equal(cache.has("a.example"), true);
  assert.equal(cache.has("b.example"), true);
});

test("POST /action exempts switch_tab, close_tab, and wait on unauthorized/blank pages while blocking DOM mutations and disallowed targets", async (t) => {
  const store = new SqliteWorkbenchStore(":memory:");
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const pages = new WorkspacePages(
    ".data",
    ["https://allowed.example"],
    [],
    [],
    [],
    [],
    "about:blank",
    false,
  );
  t.mock.method(pages, "connect", async () => {});
  t.mock.method(pages, "persist", async () => {});
  t.mock.method(pages, "control", async () => {});
  t.mock.method(pages, "controlSession", async () => {});

  const profileId = await runtime.createProfile(
    { commandId: randomUUID(), expectedVersion: 0 },
    "origin-test",
  );
  const convId = await runtime.createConversation(
    { commandId: randomUUID(), expectedVersion: 0 },
    profileId,
    "Origin gate test",
  );
  const v0 = await runtime.view(convId);
  const sessionId = v0.browser.id;
  const runId = await runtime.message(
    convId,
    { commandId: randomUUID(), expectedVersion: v0.conversation.version },
    "Recover from blank tab",
  );
  const execution = await runtime.start(runId);
  assert.ok(execution);
  const epoch = execution.run.epoch;

  const instanceId = randomUUID();
  const mockPage = {
    isClosed: () => false,
    url: () => "about:blank",
    title: async () => "",
    on: () => mockPage,
    once: () => mockPage,
  } as unknown as Page;

  const mockWorkspace = {
    page: mockPage,
    inspect: async (request: { type: string }) => ({
      binding: {
        url: "about:blank",
        profileId,
        documentId: "doc-1",
        fingerprint: "f".repeat(64),
        label: request.type,
        preview: "",
      },
      facts: {
        action: request.type,
        label: request.type,
        secret: false,
        file: false,
        search: false,
        link: false,
        submit: false,
        formText: "",
      },
    }),
    perform: async (_request: unknown, commit: () => Promise<void>) => {
      await commit();
      return JSON.stringify({ kind: "wait", ok: true });
    },
  } as unknown as WorkspacePage;

  pages.pages.set(sessionId, mockWorkspace);
  pages.instances.set(sessionId, instanceId);
  await runtime.recovery.connected(sessionId, execution.lease.epoch, instanceId, "about:blank", "");

  t.mock.method(pages, "switchTab", async () => ({
    instanceId: randomUUID(),
    url: "https://allowed.example/ok",
    title: "OK",
    tabs: [],
  }));
  t.mock.method(pages, "closeTab", async () => ({
    closedTabId: instanceId,
    activeInstanceId: randomUUID(),
    url: "https://allowed.example/ok",
    title: "OK",
    tabs: [],
  }));

  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  const postAction = (toolCallId: string, action: unknown) =>
    server.inject({
      method: "POST",
      url: "/action",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { runId, epoch, toolCallId, action },
    });

  try {
    // 1. Recovery/tab actions on about:blank MUST succeed (not blocked with 403).
    const waitRes = await postAction("tc-wait", { type: "wait" });
    assert.equal(waitRes.statusCode, 200);
    assert.equal(JSON.parse(waitRes.body).isError, false);

    const switchRes = await postAction("tc-switch", { type: "switch_tab", tabId: "tab-2" });
    assert.equal(switchRes.statusCode, 200);
    assert.equal(JSON.parse(switchRes.body).isError, false);

    const closeRes = await postAction("tc-close", { type: "close_tab", tabId: instanceId });
    assert.equal(closeRes.statusCode, 200);
    assert.equal(JSON.parse(closeRes.body).isError, false);

    // 2. Interactive DOM action on about:blank MUST remain blocked with 403 origin_not_authorized.
    const clickRes = await postAction("tc-click", {
      type: "click",
      target: {
        observationId: randomUUID(),
        documentId: randomUUID(),
        frameId: randomUUID(),
        elementId: "el-1",
      },
    });
    assert.equal(clickRes.statusCode, 403);
    assert.equal(JSON.parse(clickRes.body).error, "origin_not_authorized");

    // 3. Target-URL navigate/open_tab to unauthorized origin MUST remain blocked with 403.
    const navRes = await postAction("tc-nav", { type: "navigate", url: "http://127.0.0.1/secret" });
    assert.equal(navRes.statusCode, 403);
    assert.equal(JSON.parse(navRes.body).error, "origin_not_authorized");

    const openRes = await postAction("tc-open", { type: "open_tab", url: "https://disallowed.invalid/" });
    assert.equal(openRes.statusCode, 403);
    assert.equal(JSON.parse(openRes.body).error, "origin_not_authorized");
  } finally {
    await server.close();
    await store.close();
  }
});
