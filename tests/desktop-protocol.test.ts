import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_MAX_TABS_PER_SESSION,
  browserUrl,
  DESKTOP_NOTIFICATION_BODY_MAX,
  DESKTOP_NOTIFICATION_TITLE_MAX,
  type DesktopBridge,
  type DesktopControlMode,
  type DesktopState,
  HUMAN_TAKEOVER_AUTO_RESUME_IDLE_MS,
  isDesktopUuid,
  isVisibleSessionBlocked,
  normalizeTabUrl,
  sameDesktopBounds,
  sanitizeDesktopNotification,
  shouldAutoResumeHumanTakeover,
} from "../apps/desktop/src/protocol.ts";

test("desktop address accepts public web addresses and searches free text", () => {
  assert.equal(browserUrl(" bing.com "), "https://bing.com/");
  assert.equal(browserUrl("https://example.com/path?q=a"), "https://example.com/path?q=a");
  assert.equal(
    browserUrl("查找苹果官网"),
    `https://www.bing.com/search?q=${encodeURIComponent("查找苹果官网")}`,
  );
  for (const value of [
    "",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,test",
    "https://user:secret@example.com",
  ]) {
    assert.throws(() => browserUrl(value));
  }
});

test("per-session input blocking allows background agent sessions without blocking foreground", () => {
  const controls = new Map<string, { mode: DesktopControlMode }>([
    ["session-bg", { mode: "agent" }],
    ["session-idle", { mode: "idle" }],
    ["session-human", { mode: "human" }],
    ["session-paused", { mode: "paused" }],
    ["session-quarantined", { mode: "quarantined" }],
  ]);
  const ownedTabIds = new Set<number>([101]);

  // Background agent session with owned tab 101 must NOT block foreground idle/human/null sessions.
  assert.equal(
    isVisibleSessionBlocked({
      visibleSessionId: "session-idle",
      controls,
      activeTabId: 202,
      ownedTabIds,
    }),
    false,
  );
  assert.equal(
    isVisibleSessionBlocked({
      visibleSessionId: "session-human",
      controls,
      activeTabId: 203,
      ownedTabIds,
    }),
    false,
  );
  assert.equal(
    isVisibleSessionBlocked({
      visibleSessionId: null,
      controls,
      activeTabId: 204,
      ownedTabIds,
    }),
    false,
  );

  // Foreground agent, paused, and quarantined sessions MUST block foreground input.
  assert.equal(
    isVisibleSessionBlocked({
      visibleSessionId: "session-bg",
      controls,
      activeTabId: 101,
      ownedTabIds: new Set<number>(),
    }),
    true,
  );
  assert.equal(
    isVisibleSessionBlocked({
      visibleSessionId: "session-paused",
      controls,
      activeTabId: 205,
      ownedTabIds,
    }),
    true,
  );
  assert.equal(
    isVisibleSessionBlocked({
      visibleSessionId: "session-quarantined",
      controls,
      activeTabId: 206,
      ownedTabIds,
    }),
    true,
  );

  // Active tab directly owned by an agent MUST block even if control mode is idle.
  assert.equal(
    isVisibleSessionBlocked({
      visibleSessionId: "session-idle",
      controls,
      activeTabId: 101,
      ownedTabIds,
    }),
    true,
  );
});

test("notification payload validation and sanitization enforces lengths, control chars, and UUIDs", () => {
  const uuid = "550E8400-E29B-41D4-A716-446655440000";
  assert.equal(isDesktopUuid(uuid), true);
  assert.equal(isDesktopUuid("not-a-uuid"), false);
  assert.equal(isDesktopUuid(null), false);

  assert.deepEqual(
    sanitizeDesktopNotification({
      title: "  任务已完成\n请查看结果  ",
      body: "后台对话\t已完成\r\n商品比价",
      conversationId: ` ${uuid} `,
    }),
    {
      title: "任务已完成 请查看结果",
      body: "后台对话 已完成 商品比价",
      conversationId: uuid.toLowerCase(),
    },
  );

  assert.deepEqual(
    sanitizeDesktopNotification({
      title: "需要人工确认",
      body: "",
    }),
    {
      title: "需要人工确认",
      body: "",
    },
  );

  assert.deepEqual(
    sanitizeDesktopNotification({
      title: "无需对话 ID",
      body: "测试正文",
      conversationId: undefined,
    }),
    {
      title: "无需对话 ID",
      body: "测试正文",
    },
  );

  const longTitle = "A".repeat(DESKTOP_NOTIFICATION_TITLE_MAX + 50);
  const longBody = `${"B".repeat(DESKTOP_NOTIFICATION_BODY_MAX - 1)}😀extra`;
  const truncated = sanitizeDesktopNotification({ title: longTitle, body: longBody });
  assert.equal(truncated.title.length, DESKTOP_NOTIFICATION_TITLE_MAX);
  assert.ok(truncated.body.length <= DESKTOP_NOTIFICATION_BODY_MAX);
  // Ensure surrogate pair at boundary was not split into a lone high surrogate.
  assert.equal(truncated.body.charCodeAt(truncated.body.length - 1) < 0xd800, true);

  for (const invalid of [
    null,
    undefined,
    "hello",
    [],
    { title: "", body: "ok" },
    { title: "   \n\t  ", body: "ok" },
    { title: 123, body: "ok" },
    { title: "ok", body: 123 },
    { title: "ok", body: "ok", conversationId: "" },
    { title: "ok", body: "ok", conversationId: "not-a-uuid" },
    { title: "ok", body: "ok", conversationId: "../etc/passwd" },
    { title: "ok", body: "ok", conversationId: 42 },
  ]) {
    assert.throws(() => sanitizeDesktopNotification(invalid));
  }
});

test("sameDesktopBounds deduplicates unchanged or hidden native browser bounds", () => {
  assert.equal(sameDesktopBounds(null, { x: 500, y: 80, width: 600, height: 700, visible: true }), false);
  assert.equal(
    sameDesktopBounds(
      { x: 500.2, y: 80.4, width: 600.1, height: 700.3, visible: true },
      { x: 500, y: 80, width: 600, height: 700, visible: true },
    ),
    true,
  );
  assert.equal(
    sameDesktopBounds(
      { x: 500, y: 80, width: 600, height: 700, visible: true },
      { x: 501, y: 80, width: 600, height: 700, visible: true },
    ),
    false,
  );
  assert.equal(
    sameDesktopBounds(
      { x: 500, y: 80, width: 600, height: 700, visible: true },
      { x: 500, y: 80, width: 600, height: 700, visible: false },
    ),
    false,
  );
  assert.equal(
    sameDesktopBounds(
      { x: 0, y: 0, width: 1, height: 1, visible: false },
      { x: 500, y: 80, width: 600, height: 700, visible: false },
    ),
    true,
  );
});

test("tab URL normalization deduplicates hash fragments and trailing slashes under 5-tab cap", () => {
  assert.equal(AGENT_MAX_TABS_PER_SESSION, 5);
  assert.equal(
    normalizeTabUrl("https://mobile.yangkeduo.com/search_result.html/?search_key=iphone#top"),
    normalizeTabUrl("https://mobile.yangkeduo.com/search_result.html?search_key=iphone"),
  );
  assert.equal(normalizeTabUrl("https://www.apple.com.cn/#hero"), "https://www.apple.com.cn/");
  assert.notEqual(
    normalizeTabUrl("https://item.jd.com/1001.html"),
    normalizeTabUrl("https://item.jd.com/1002.html"),
  );
});

test("shouldAutoResumeHumanTakeover gates idle auto-resume and prevents duplicate triggers", () => {
  assert.equal(HUMAN_TAKEOVER_AUTO_RESUME_IDLE_MS, 4500);

  const base = {
    autoResumeOnIdle: true,
    isLoginHandoff: false,
    humanControlled: true,
    canResumeAgent: true,
    controlBusy: false,
    lastUserInputAt: 10_000,
    now: 14_500,
    lastResumedInputAt: null as number | null,
    resumedInTakeover: false,
  };

  // Exactly at 4500ms and beyond -> triggers auto-resume.
  assert.equal(shouldAutoResumeHumanTakeover(base), true);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, now: 16_000 }), true);

  // Before 4500ms threshold -> stays in human control.
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, now: 14_499 }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, now: 9_999 }), false);

  // Disabled flags, login handoff, non-human mode, or busy control -> never auto-resumes.
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, autoResumeOnIdle: false }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, isLoginHandoff: true }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, humanControlled: false }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, canResumeAgent: false }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, controlBusy: true }), false);

  // Missing or invalid timestamps -> never auto-resumes.
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, lastUserInputAt: 0 }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, lastUserInputAt: -1 }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, lastUserInputAt: Number.NaN }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, now: Number.NaN }), false);

  // Duplicate protection for the same lastUserInputAt or same takeover epoch.
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, lastResumedInputAt: 10_000 }), false);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, lastResumedInputAt: 12_000 }), false);
  assert.equal(
    shouldAutoResumeHumanTakeover({
      ...base,
      lastUserInputAt: 20_000,
      now: 25_000,
      lastResumedInputAt: 10_000,
      resumedInTakeover: true,
    }),
    false,
  );

  // Subsequent takeover epoch with fresh user input -> triggers again after idle threshold.
  assert.equal(
    shouldAutoResumeHumanTakeover({
      ...base,
      lastUserInputAt: 20_000,
      now: 24_499,
      lastResumedInputAt: 10_000,
      resumedInTakeover: false,
    }),
    false,
  );
  assert.equal(
    shouldAutoResumeHumanTakeover({
      ...base,
      lastUserInputAt: 20_000,
      now: 24_500,
      lastResumedInputAt: 10_000,
      resumedInTakeover: false,
    }),
    true,
  );

  // Custom idle threshold override.
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, now: 12_000, idleMs: 2000 }), true);
  assert.equal(shouldAutoResumeHumanTakeover({ ...base, now: 11_999, idleMs: 2000 }), false);

  // Verify DesktopState & DesktopBridge optional telemetry / workspace IPC fields compile cleanly.
  const stateSample: DesktopState = {
    tabs: [],
    activeId: 0,
    canGoBack: false,
    canGoForward: false,
    agentOwned: false,
    humanControlled: true,
    controlMode: "human",
    lastUserInputAt: 10_000,
  };
  assert.equal(stateSample.lastUserInputAt, 10_000);

  const bridgeSample: Pick<DesktopBridge, "pickDirectory" | "revealPath"> = {
    pickDirectory: async () => "/tmp/workspace",
    revealPath: async () => true,
  };
  assert.equal(typeof bridgeSample.pickDirectory, "function");
  assert.equal(typeof bridgeSample.revealPath, "function");
});
