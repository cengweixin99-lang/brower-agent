import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BaseWindow,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Notification,
  safeStorage,
  session,
  shell,
  WebContentsView,
} from "electron";
import { bridgeTrace, desktopEvent, traceCommand } from "./diagnostics.ts";
import {
  AGENT_MAX_TABS_PER_SESSION,
  browserUrl,
  type DesktopBounds,
  type DesktopCommand,
  type DesktopControlMode,
  type DesktopNotification,
  type DesktopState,
  isDesktopUuid,
  isVisibleSessionBlocked,
  normalizeTabUrl,
  sameDesktopBounds,
  sanitizeDesktopNotification,
  UnexpectedTabDestroyTracker,
} from "./protocol.ts";
import { GatewayFence } from "./workbench-fence.ts";

const root = process.env.PBA_PROJECT_ROOT;
if (!root) throw new Error("Launch with pnpm dev:desktop");
const ui = process.env.PBA_DESKTOP_UI_URL ?? "http://127.0.0.1:5173";
if (new URL(ui).hostname !== "127.0.0.1") throw new Error("Desktop UI must use loopback");
const home = browserUrl(process.env.PBA_DESKTOP_HOME_URL ?? "https://www.bing.com/");
const bridgeFile = path.join(root, ".data/desktop-bridge.json");
const modelKeyFile = path.join(root, ".data/model-key.enc");
const token = randomBytes(32).toString("hex");
const cdpPort = Number(process.env.PBA_DESKTOP_CDP_PORT ?? 9333);
app.setName("Browse Agent");
app.setPath("userData", path.join(root, ".data/desktop-profile"));
app.commandLine.appendSwitch("remote-debugging-port", String(cdpPort));
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
app.commandLine.appendSwitch("disable-quic");
if (!app.requestSingleInstanceLock()) app.exit(0);

interface Tab {
  instanceId: string;
  replacing?: boolean;
  intentionalClose?: boolean;
  view: WebContentsView;
  visible?: boolean;
  error: string | null;
  owner: string | null;
  browserSessionId: string | null;
  profileId: string | null;
}
const tabs = new Map<number, Tab>();
let activeId = 0;
let visibleSessionId: string | null = null;
const lastActive = new Map<string, number>();
const lastUserInputAt = new Map<string, number>();
const USER_INPUT_EVENT_TYPES: ReadonlySet<string> = new Set([
  "mouseDown",
  "mouseUp",
  "mouseWheel",
  "keyDown",
  "char",
  "gestureTap",
  "touchStart",
]);
type WorkspaceControl = { epoch: number; mode: DesktopControlMode };
const workspaceControls = new Map<string, WorkspaceControl>();
const ownedTabs = new Map<string, number>();
const activeNotifications = new Set<Notification>();
const downloadGuardedSessions = new WeakSet<Electron.Session>();
const closeGuardedSessions = new WeakSet<Electron.Session>();
const tabPreload = fileURLToPath(new URL("./tab-preload.cjs", import.meta.url));
const unexpectedDestroys = new UnexpectedTabDestroyTracker();
const gatewayFence = new GatewayFence();
function workspaceTab(sessionId: string, instanceId: unknown) {
  const candidates = [...tabs.values()].filter((t) => t.browserSessionId === sessionId);
  return (
    candidates.find((t) => t.instanceId === instanceId) ??
    candidates.find((t) => t.view.webContents.id === lastActive.get(sessionId)) ??
    candidates[0]
  );
}
function sessionTabs(sessionId: string): [number, Tab][] {
  return [...tabs.entries()].filter(
    ([, tab]) => tab.browserSessionId === sessionId && !tab.view.webContents.isDestroyed(),
  );
}
function tabSummaries(sessionId: string, activeInstanceId?: string | null) {
  const ownedId = ownedTabs.get(sessionId);
  const currentActive =
    activeInstanceId ??
    (ownedId !== undefined ? tabs.get(ownedId)?.instanceId : undefined) ??
    (lastActive.has(sessionId) ? tabs.get(lastActive.get(sessionId) ?? 0)?.instanceId : undefined);
  return sessionTabs(sessionId).map(([, tab]) => ({
    id: tab.instanceId,
    title: (tab.view.webContents.getTitle() || "New Tab").slice(0, 120),
    url: tab.view.webContents.getURL().slice(0, 400),
    active: tab.instanceId === currentActive,
  }));
}
function transferTabOwnership(sessionId: string, targetWebContentsId: number, runId: string | null) {
  const prevOwnedId = ownedTabs.get(sessionId);
  if (prevOwnedId !== undefined && prevOwnedId !== targetWebContentsId) {
    const prevOwned = tabs.get(prevOwnedId);
    if (prevOwned) prevOwned.owner = null;
  }
  const target = tabs.get(targetWebContentsId);
  if (target && runId && workspaceControls.get(sessionId)?.mode === "agent") {
    target.owner = runId;
    ownedTabs.set(sessionId, targetWebContentsId);
  }
  lastActive.set(sessionId, targetWebContentsId);
  if (visibleSessionId === sessionId) activeId = targetWebContentsId;
  layout();
}
function inputBlocked(): boolean {
  return isVisibleSessionBlocked({
    visibleSessionId,
    controls: workspaceControls,
    activeTabId: activeId,
    ownedTabIds: new Set(ownedTabs.values()),
  });
}
function showDesktopNotification(input: unknown): boolean {
  const payload = sanitizeDesktopNotification(input);
  if (!Notification.isSupported()) return false;
  const notification = new Notification({
    title: payload.title,
    body: payload.body,
  });
  activeNotifications.add(notification);
  const cleanup = () => {
    activeNotifications.delete(notification);
  };
  notification.on("click", () => {
    cleanup();
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      focusUi();
    }
    if (
      payload.conversationId &&
      isDesktopUuid(payload.conversationId) &&
      uiView &&
      !uiView.webContents.isDestroyed()
    ) {
      uiView.webContents.send("desktop-browser:focus-conversation", payload.conversationId);
    }
  });
  notification.on("close", cleanup);
  notification.on("failed", cleanup);
  notification.show();
  return true;
}
let lastHeartbeat = 0;
let bounds: DesktopBounds = { x: 600, y: 90, width: 600, height: 700, visible: false };
let window: BaseWindow;
let uiView: WebContentsView;
let shield: WebContentsView;
let shieldVisible = false;
let quitting = false;
function focusUi(force = false) {
  if (!window || window.isDestroyed() || !uiView || uiView.webContents.isDestroyed()) return;
  if (force || !uiView.webContents.isFocused()) {
    uiView.webContents.focus();
  }
}
function sameRect(a: Electron.Rectangle, b: Electron.Rectangle): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
function state(): DesktopState {
  const contents = tabs.get(activeId)?.view.webContents;
  return {
    tabs: [...tabs]
      .filter(([, tab]) => tab.browserSessionId === visibleSessionId)
      .map(([id, tab]) => ({
        id,
        title: tab.view.webContents.getTitle() || (tab.owner ? "Agent" : "Bing"),
        url: tab.view.webContents.getURL(),
        loading: tab.view.webContents.isLoading(),
        error: tab.error,
      })),
    activeId,
    canGoBack: contents?.navigationHistory.canGoBack() ?? false,
    canGoForward: contents?.navigationHistory.canGoForward() ?? false,
    agentOwned:
      inputBlocked() || (tabs.get(activeId)?.owner !== null && tabs.get(activeId)?.owner !== undefined),
    humanControlled: visibleSessionId !== null && workspaceControls.get(visibleSessionId)?.mode === "human",
    controlMode: (visibleSessionId ? workspaceControls.get(visibleSessionId)?.mode : undefined) ?? "idle",
    lastUserInputAt: visibleSessionId ? (lastUserInputAt.get(visibleSessionId) ?? 0) : 0,
  };
}
function layout() {
  if (!window || window.isDestroyed()) return;
  const [width = 1, height = 1] = window.getContentSize();
  const tabRect = {
    x: Math.max(0, Math.round(bounds.x)),
    y: Math.max(0, Math.round(bounds.y)),
    width: Math.max(1, Math.min(Math.round(bounds.width), width - Math.round(bounds.x))),
    height: Math.max(1, Math.min(Math.round(bounds.height), height - Math.round(bounds.y))),
  };
  let restoreUiFocus = false;
  for (const [id, tab] of tabs) {
    const visible = bounds.visible && id === activeId;
    // Workspaces must never overlap. Background pages remain alive; captures
    // may be unavailable while their native view is hidden. Size new views
    // before hiding them: Electron can otherwise leave their initial renderer
    // viewport at zero, making block text disappear from DOM observations.
    if (!sameRect(tab.view.getBounds(), tabRect)) tab.view.setBounds(tabRect);
    if (tab.visible !== visible) {
      if (!visible && tab.view.webContents.isFocused()) restoreUiFocus = true;
      tab.view.setVisible(visible);
      tab.visible = visible;
    }
  }
  const uiRect = { x: 0, y: 0, width, height };
  if (!sameRect(uiView.getBounds(), uiRect)) uiView.setBounds(uiRect);
  // Never call addChildView(uiView) repeatedly: on macOS Electron re-parenting an
  // already-attached NSView drops firstResponder / NSTextInputContext and freezes
  // Chinese IME composition mid-typing while the DOM caret stays visible.
  // Z-order is permanently maintained as [uiView (0), ...tabs, shield (top)].
  if (shield) {
    const blocked = bounds.visible && inputBlocked();
    if (shieldVisible !== blocked) {
      if (!blocked && shield.webContents.isFocused()) restoreUiFocus = true;
      shield.setVisible(blocked);
      shieldVisible = blocked;
    }
    if (blocked) {
      if (tabs.get(activeId)?.view.webContents.isFocused() || shield.webContents.isFocused()) {
        restoreUiFocus = true;
      }
      const active = tabs.get(activeId);
      if (active) {
        const activeRect = active.view.getBounds();
        if (!sameRect(shield.getBounds(), activeRect)) shield.setBounds(activeRect);
      }
    }
  }
  if (restoreUiFocus) focusUi(true);
}
function navigate(tab: Tab, url: string) {
  tab.error = null;
  void tab.view.webContents.loadURL(url).catch(() => {
    tab.error = "网页加载失败，请检查网络后重试。";
  });
}
function createTab(
  url = home,
  browserSessionId: string | null = null,
  profileId: string | null = null,
  options: { background?: boolean } = {},
): number {
  // A conversation owns its tab group. Background conversations must not consume
  // another conversation's tab allowance or make reconnection look like loss.
  // Each profile runs in its own isolated Electron partition (`persist:pba-profile-<id>`)
  // and ephemeral tabs get a unique non-persistent partition (`pba-<random>`), keeping
  // site cookies/storage isolated across profiles and separated from `uiView`'s default session.
  if ([...tabs.values()].filter((tab) => tab.browserSessionId === browserSessionId).length >= 12)
    throw new Error("每个对话最多打开 12 个标签页");
  const view = new WebContentsView({
    webPreferences: {
      partition: profileId ? `persist:pba-profile-${profileId}` : `pba-${randomBytes(16).toString("hex")}`,
      preload: tabPreload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      javascript: true,
      disableBlinkFeatures: "SharedWorker",
      backgroundThrottling: false,
    },
  });
  const tab: Tab = { view, error: null, owner: null, browserSessionId, profileId, instanceId: randomUUID() };
  const contents = view.webContents;
  const id = contents.id;
  contents.on("focus", () => {
    if (inputBlocked() || !bounds.visible || id !== activeId) {
      focusUi();
    }
  });
  contents.on("input-event", (_event, input) => {
    if (USER_INPUT_EVENT_TYPES.has(input.type) && tab.browserSessionId) {
      lastUserInputAt.set(tab.browserSessionId, Date.now());
    }
  });
  tabs.set(id, tab);
  const activate = !options.background;
  if (activate) {
    activeId = id;
    visibleSessionId = browserSessionId;
  }
  if (browserSessionId && (activate || !lastActive.has(browserSessionId))) {
    lastActive.set(browserSessionId, id);
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (tab.browserSessionId) {
      try {
        navigate(tab, browserUrl(url));
      } catch {
        /* Non-web windows stay blocked. */
      }
    }
    return { action: "deny" };
  });
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);
  if (!downloadGuardedSessions.has(contents.session)) {
    downloadGuardedSessions.add(contents.session);
    contents.session.on("will-download", (event) => event.preventDefault());
  }
  if (!closeGuardedSessions.has(contents.session)) {
    closeGuardedSessions.add(contents.session);
    try {
      const existing = contents.session.getPreloadScripts();
      if (!existing.some((script) => script.filePath === tabPreload)) {
        contents.session.registerPreloadScript({
          id: "pba-tab-close-guard",
          type: "frame",
          filePath: tabPreload,
        });
      }
    } catch {
      /* Main frame still runs tabPreload via webPreferences.preload. */
    }
  }
  const guard = (event: Electron.Event, target: string) => {
    try {
      browserUrl(target);
    } catch {
      event.preventDefault();
    }
  };
  contents.on("will-navigate", guard);
  contents.on("will-redirect", guard);
  contents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
    if (mainFrame && code !== -3) {
      tab.error = "网页加载失败，请检查网络后重试。";
      desktopEvent("page.load_failed", tab.browserSessionId);
    }
  });
  contents.on("did-finish-load", () => {
    tab.error = null;
  });
  contents.on("render-process-gone", (_event, details) => {
    desktopEvent("page.crashed", tab.browserSessionId, {
      reason: details.reason,
      exitCode: details.exitCode,
    });
    tab.instanceId = randomUUID();
    tab.error = "页面进程已退出，正在恢复；未保存的页面内容已丢失。";
    if (tab.browserSessionId) {
      const old = workspaceControls.get(tab.browserSessionId);
      workspaceControls.set(tab.browserSessionId, { epoch: old?.epoch ?? 0, mode: "quarantined" });
    }
    layout();
  });
  contents.on("destroyed", () => {
    const wasActive = activeId === id;
    const unexpected = !quitting && !tab.replacing && !tab.intentionalClose;
    let throttled = false;
    if (unexpected && tab.browserSessionId) {
      const result = unexpectedDestroys.record(tab.browserSessionId);
      throttled = result.throttled;
      desktopEvent(
        "page.destroyed",
        tab.browserSessionId,
        {
          unexpected: true,
          wasActive,
          replacing: false,
          quitting: false,
          recentUnexpected: result.recentCount,
          throttled,
        },
        "error",
      );
      if (throttled) {
        desktopEvent("page.destroy_throttled", tab.browserSessionId, {
          recentUnexpected: result.recentCount,
        });
        const old = workspaceControls.get(tab.browserSessionId);
        workspaceControls.set(tab.browserSessionId, { epoch: old?.epoch ?? 0, mode: "quarantined" });
      }
    } else {
      desktopEvent(
        "page.destroyed",
        tab.browserSessionId,
        {
          unexpected,
          wasActive,
          replacing: Boolean(tab.replacing),
          quitting,
        },
        unexpected ? "error" : "info",
      );
    }
    tabs.delete(id);
    if (tab.browserSessionId && ownedTabs.get(tab.browserSessionId) === id) {
      ownedTabs.delete(tab.browserSessionId);
    }
    if (tab.browserSessionId && lastActive.get(tab.browserSessionId) === id) {
      const nextForSession = [...tabs].find(
        ([, item]) => item.browserSessionId === tab.browserSessionId,
      )?.[0];
      if (nextForSession !== undefined) lastActive.set(tab.browserSessionId, nextForSession);
      else lastActive.delete(tab.browserSessionId);
    }
    if (activeId === id)
      activeId = [...tabs].find(([, item]) => item.browserSessionId === visibleSessionId)?.[0] ?? 0;
    if (
      !quitting &&
      !tab.replacing &&
      !throttled &&
      activeId === 0 &&
      tab.browserSessionId === visibleSessionId
    )
      createTab(home, visibleSessionId, tab.profileId);
    else if (!quitting && !tab.replacing && !throttled && !tabs.size) createTab();
    layout();
  });
  const uiHadFocus = Boolean(uiView && !uiView.webContents.isDestroyed() && uiView.webContents.isFocused());
  if (!activate) {
    view.setVisible(false);
    tab.visible = false;
  }
  const shieldIndex = shield ? window.contentView.children.indexOf(shield) : -1;
  if (shieldIndex >= 0) window.contentView.addChildView(view, shieldIndex);
  else window.contentView.addChildView(view);
  layout();
  if (uiHadFocus) focusUi();
  navigate(tab, url);
  return id;
}
function trusted(event: IpcMainEvent | IpcMainInvokeEvent) {
  if (
    event.sender !== uiView.webContents ||
    event.senderFrame !== uiView.webContents.mainFrame ||
    new URL(event.senderFrame.url).origin !== new URL(ui).origin
  )
    throw new Error("Untrusted desktop caller");
}
function command(input: DesktopCommand) {
  if (!input || typeof input !== "object") throw new Error("Invalid browser command");
  if (input.type === "focusSession") {
    if (!/^[a-f0-9-]{36}$/.test(input.browserSessionId)) throw new Error("Invalid browser session");
    if (typeof input.profileId !== "string" || !/^[a-f0-9-]{36}$/.test(input.profileId))
      throw new Error("Invalid profile");
    unexpectedDestroys.clear(input.browserSessionId);
    const existing =
      [...tabs].find(
        ([id, item]) =>
          item.browserSessionId === input.browserSessionId && id === lastActive.get(input.browserSessionId),
      ) ?? [...tabs].find(([, item]) => item.browserSessionId === input.browserSessionId);
    if (existing && input.profileId && existing[1].profileId !== input.profileId)
      throw new Error("Profile mismatch");
    // Switching the visible workspace does not transfer automation ownership.
    const prevActiveId = activeId;
    const prevVisibleSession = visibleSessionId;
    if (existing) activeId = existing[0];
    else
      createTab(
        input.url && input.url !== "about:blank" ? browserUrl(input.url) : home,
        input.browserSessionId,
        input.profileId ?? null,
      );
    visibleSessionId = input.browserSessionId;
    if (activeId !== prevActiveId || visibleSessionId !== prevVisibleSession) layout();
    return state();
  }
  if (inputBlocked()) throw new Error("浏览器控制权尚未交给你，请先点击人工接管。");
  const visibleOwned = visibleSessionId !== null && ownedTabs.has(visibleSessionId);
  if (visibleOwned && ["new", "select", "close"].includes(input.type))
    throw new Error("接管期间请保留当前任务标签页。");
  const tab = tabs.get(activeId);
  switch (input.type) {
    case "new":
      if (visibleSessionId) unexpectedDestroys.clear(visibleSessionId);
      createTab(home, visibleSessionId, tab?.profileId ?? null);
      break;
    case "select":
      if (!tabs.has(input.id) || tabs.get(input.id)?.browserSessionId !== visibleSessionId)
        throw new Error("标签已关闭");
      activeId = input.id;
      if (visibleSessionId) lastActive.set(visibleSessionId, activeId);
      layout();
      break;
    case "close": {
      const target = tabs.get(input.id);
      if (target?.browserSessionId !== visibleSessionId) throw new Error("Workspace mismatch");
      target.intentionalClose = true;
      target.view.webContents.close();
      break;
    }
    case "navigate":
      if (typeof input.url !== "string") throw new Error("Invalid address");
      if (visibleSessionId) unexpectedDestroys.clear(visibleSessionId);
      if (tab) navigate(tab, browserUrl(input.url));
      break;
    case "home":
      if (visibleSessionId) unexpectedDestroys.clear(visibleSessionId);
      if (tab) navigate(tab, home);
      break;
    case "back":
      if (tab?.view.webContents.navigationHistory.canGoBack())
        tab.view.webContents.navigationHistory.goBack();
      break;
    case "forward":
      if (tab?.view.webContents.navigationHistory.canGoForward())
        tab.view.webContents.navigationHistory.goForward();
      break;
    case "reload":
      if (visibleSessionId) unexpectedDestroys.clear(visibleSessionId);
      tab?.view.webContents.reload();
      break;
    default:
      throw new Error("Invalid browser command");
  }
  return state();
}
async function start() {
  await app.whenReady();
  window = new BaseWindow({
    width: 1500,
    height: 980,
    minWidth: 900,
    minHeight: 640,
    title: "Browse Agent",
  });
  uiView = new WebContentsView({
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      backgroundThrottling: false,
    },
  });
  uiView.setBackgroundColor("#ffffff");
  window.contentView.addChildView(uiView);
  window.maximize();
  layout();
  uiView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const uiOriginGuard = (event: Electron.Event, target: string) => {
    try {
      if (new URL(target).origin !== new URL(ui).origin) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  };
  uiView.webContents.on("will-navigate", uiOriginGuard);
  uiView.webContents.on("will-redirect", uiOriginGuard);
  window.on("resize", layout);
  window.on("focus", () => {
    const activeTabFocused = Boolean(
      bounds.visible && !inputBlocked() && tabs.get(activeId)?.view.webContents.isFocused(),
    );
    if (!activeTabFocused || shield?.webContents.isFocused()) {
      focusUi();
    }
  });
  window.on("close", () => {
    quitting = true;
    for (const tab of tabs.values()) {
      tab.intentionalClose = true;
      tab.view.webContents.close();
    }
    shield?.webContents.close();
    uiView.webContents.close();
  });
  ipcMain.handle("browser:state", (event) => {
    trusted(event);
    return state();
  });
  ipcMain.handle("browser:command", (event, input: DesktopCommand) => {
    trusted(event);
    return traceCommand(() => command(input));
  });
  ipcMain.handle("desktop-browser:notify", (event, input: DesktopNotification) => {
    trusted(event);
    return showDesktopNotification(input);
  });
  ipcMain.handle("desktop-browser:pick-directory", async (event) => {
    trusted(event);
    try {
      const result = await dialog.showOpenDialog(window, {
        properties: ["openDirectory", "createDirectory"],
      });
      return result.canceled ? null : (result.filePaths[0] ?? null);
    } finally {
      focusUi(true);
    }
  });
  ipcMain.on("desktop-browser:focus-ui", (event) => {
    trusted(event);
    focusUi();
  });
  ipcMain.handle("desktop-browser:reveal-path", (event, targetPath: unknown) => {
    trusted(event);
    if (typeof targetPath !== "string" || !path.isAbsolute(targetPath) || targetPath.includes("\0")) {
      throw new Error("Invalid path");
    }
    shell.showItemInFolder(targetPath);
    return true;
  });
  ipcMain.on("browser:bounds", (event, input: DesktopBounds) => {
    trusted(event);
    if (
      !input ||
      [input.x, input.y, input.width, input.height].some(
        (n) => typeof n !== "number" || !Number.isFinite(n) || Math.abs(n) > 20000,
      ) ||
      typeof input.visible !== "boolean"
    )
      return;
    const nextBounds: DesktopBounds = input.visible
      ? {
          x: Math.round(input.x),
          y: Math.round(input.y),
          width: Math.round(input.width),
          height: Math.round(input.height),
          visible: true,
        }
      : { ...bounds, visible: false };
    if (sameDesktopBounds(bounds, nextBounds)) return;
    bounds = nextBounds;
    layout();
  });
  shield = new WebContentsView({
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, javascript: false },
  });
  shield.setBackgroundColor("#00000000");
  shield.setVisible(false);
  shieldVisible = false;
  window.contentView.addChildView(shield);
  await shield.webContents.loadURL(
    "data:text/html,<html><body style='margin:0;width:100vw;height:100vh;background:transparent;cursor:pointer'></body></html>",
  );
  shield.webContents.on("focus", () => {
    focusUi();
  });
  let lastTakeoverAt = 0;
  shield.webContents.on("input-event", (_event, input) => {
    if (!["mouseDown", "mouseWheel", "keyDown", "gestureTap", "touchStart"].includes(input.type)) return;
    if (!bounds.visible || !inputBlocked() || !visibleSessionId) return;
    const now = Date.now();
    if (now - lastTakeoverAt < 600) return;
    lastTakeoverAt = now;
    lastUserInputAt.set(visibleSessionId, now);
    desktopEvent("user.takeover_requested", visibleSessionId);
    if (!uiView.webContents.isDestroyed())
      uiView.webContents.send("browser:takeover-request", visibleSessionId);
  });
  createTab();
  async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
    let text = "";
    for await (const chunk of request) {
      text += String(chunk);
      if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error("Payload too large");
    }
    return JSON.parse(text) as unknown;
  }
  function sendJson(response: ServerResponse, statusCode: number, body: Record<string, unknown>) {
    response
      .writeHead(statusCode, {
        "content-type": "application/json",
        "cache-control": "no-store",
      })
      .end(JSON.stringify(body));
  }
  // Authenticated local keychain endpoint for model API key storage.
  // Intentionally bypasses bridgeTrace so secret operations never enter diagnostics.
  async function handleSecretApiKey(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method === "GET") {
      if (!safeStorage.isEncryptionAvailable()) {
        sendJson(response, 503, {
          available: false,
          configured: false,
          apiKey: null,
          error: "keychain_unavailable",
        });
        return;
      }
      try {
        const encrypted = await readFile(modelKeyFile);
        const decrypted = safeStorage.decryptString(encrypted).trim();
        if (!decrypted) {
          sendJson(response, 200, { available: true, configured: false, apiKey: null });
          return;
        }
        sendJson(response, 200, { available: true, configured: true, apiKey: decrypted });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          sendJson(response, 200, { available: true, configured: false, apiKey: null });
          return;
        }
        sendJson(response, 500, {
          available: true,
          configured: false,
          apiKey: null,
          error: "decrypt_failed",
        });
      }
      return;
    }
    if (request.method === "PUT") {
      if (!safeStorage.isEncryptionAvailable()) {
        sendJson(response, 503, { ok: false, error: "keychain_unavailable" });
        return;
      }
      try {
        const input = await readJsonBody(request, 2048);
        if (!input || typeof input !== "object" || !("apiKey" in input) || typeof input.apiKey !== "string") {
          sendJson(response, 400, { ok: false, error: "invalid_api_key" });
          return;
        }
        const key = input.apiKey.trim();
        if (!key || key.length > 500 || /[\r\n]/.test(key)) {
          sendJson(response, 400, { ok: false, error: "invalid_api_key" });
          return;
        }
        const encrypted = safeStorage.encryptString(key);
        await mkdir(path.dirname(modelKeyFile), { recursive: true });
        await writeFile(modelKeyFile, encrypted, { mode: 0o600 });
        await chmod(modelKeyFile, 0o600);
        sendJson(response, 200, { ok: true, storage: "keychain" });
      } catch {
        sendJson(response, 400, { ok: false, error: "invalid_request" });
      }
      return;
    }
    if (request.method === "DELETE") {
      await rm(modelKeyFile, { force: true });
      sendJson(response, 200, { ok: true });
      return;
    }
    response.writeHead(405).end();
  }
  async function handleProfileClear(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    try {
      const input = await readJsonBody(request, 1024);
      if (
        !input ||
        typeof input !== "object" ||
        !("profileId" in input) ||
        typeof input.profileId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(input.profileId)
      ) {
        sendJson(response, 400, { ok: false, error: "invalid_profile" });
        return;
      }
      const profileId = input.profileId;
      for (const tab of tabs.values()) {
        if (tab.profileId !== profileId) continue;
        const mode = tab.browserSessionId ? workspaceControls.get(tab.browserSessionId)?.mode : undefined;
        if (tab.owner !== null || mode === "agent") {
          sendJson(response, 409, { ok: false, error: "profile_in_use" });
          return;
        }
      }
      const targetSession = session.fromPartition(`persist:pba-profile-${profileId}`);
      await targetSession.clearStorageData();
      await targetSession.clearCache();
      await targetSession.clearAuthCache();
      await targetSession.cookies.flushStore();
      sendJson(response, 200, { ok: true, cleared: true });
    } catch {
      sendJson(response, 400, { ok: false, error: "invalid_request" });
    }
  }
  async function handleNotify(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    try {
      const input = await readJsonBody(request, 4096);
      const shown = showDesktopNotification(input);
      sendJson(response, 200, { ok: true, shown });
    } catch {
      sendJson(response, 400, { ok: false, error: "invalid_notification" });
    }
  }
  const server = createServer(async (request, response) => {
    const supplied = Buffer.from(request.headers.authorization ?? "");
    const expected = Buffer.from(`Bearer ${token}`);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      response.writeHead(401).end();
      return;
    }
    if (request.url === "/secret/api-key") {
      await handleSecretApiKey(request, response);
      return;
    }
    if (request.url === "/profile/clear") {
      await handleProfileClear(request, response);
      return;
    }
    if (request.url === "/notify") {
      await handleNotify(request, response);
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const trace = bridgeTrace(request, response);
    try {
      if (request.url !== "/workbench-attach") gatewayFence.check(request.headers["x-workbench-owner"]);
      if (request.url === "/ping") {
        lastHeartbeat = Date.now();
        response.writeHead(204).end();
        return;
      }
      if (
        ![
          "/claim",
          "/workbench-control",
          "/workbench-visibility",
          "/workbench-attach",
          "/workbench-page",
          "/workbench-snapshot",
          "/workbench-tabs",
          "/workbench-tab-open",
          "/workbench-tab-switch",
          "/workbench-tab-close",
        ].includes(request.url ?? "")
      ) {
        response.writeHead(404).end();
        return;
      }
      let text = "";
      for await (const chunk of request) {
        text += String(chunk);
        if (text.length > 8192) throw new Error("Invalid request");
      }
      const input: unknown = JSON.parse(text);
      trace.correlate(input);
      if (
        !input ||
        typeof input !== "object" ||
        !("sessionId" in input) ||
        typeof input.sessionId !== "string" ||
        !/^[\w-]{1,128}$/.test(input.sessionId)
      )
        throw new Error("Invalid session");
      if (request.url === "/workbench-attach") {
        if (!("ownerId" in input) || typeof input.ownerId !== "string" || !("pid" in input))
          throw new Error("Invalid owner");
        gatewayFence.attach(input.ownerId, Number(input.pid));
        // Retain pages on gateway death; revoke only control and stale ownership.
        for (const tab of tabs.values()) {
          if (!tab.browserSessionId) continue;
          tab.owner = null;
          const old = workspaceControls.get(tab.browserSessionId);
          workspaceControls.set(tab.browserSessionId, { epoch: old?.epoch ?? 0, mode: "paused" });
        }
        ownedTabs.clear();
        lastHeartbeat = Date.now();
        layout();
        response.writeHead(204).end();
        return;
      }
      if (request.url === "/workbench-snapshot") {
        const tab = workspaceTab(input.sessionId, "instanceId" in input ? input.instanceId : null);
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            instanceId: tab?.instanceId ?? null,
            crashed: tab?.view.webContents.isCrashed() ?? false,
          }),
        );
        return;
      }
      if (request.url === "/workbench-page") {
        if (
          !("profileId" in input) ||
          typeof input.profileId !== "string" ||
          !/^[a-f0-9-]{36}$/.test(input.profileId)
        )
          throw new Error("Invalid profile");
        let tab = workspaceTab(input.sessionId, "instanceId" in input ? input.instanceId : null);
        if (tab && tab.profileId !== input.profileId) throw new Error("Profile mismatch");
        const wasActive = tab !== undefined && tab.view.webContents.id === activeId;
        if (tab?.view.webContents.isCrashed()) {
          // A crashed CDP Page cannot be reused reliably. Replace its native
          // target, retaining the partition but never claiming its DOM survived.
          tab.replacing = true;
          tab.intentionalClose = true;
          tab.view.webContents.close();
          tab = undefined;
        }
        if (!tab) {
          if (unexpectedDestroys.isThrottled(input.sessionId)) {
            desktopEvent("page.destroy_throttled", input.sessionId);
            sendJson(response, 429, { error: "tab_recreate_throttled" });
            return;
          }
          const isBackground = visibleSessionId !== input.sessionId || (!wasActive && tabs.has(activeId));
          const id = createTab("about:blank", input.sessionId, input.profileId, {
            background: isBackground,
          });
          tab = tabs.get(id);
          if (tab) lastActive.set(input.sessionId, id);
        }
        if (!tab) throw new Error("Missing page");
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            targetId: tab.view.webContents.getOrCreateDevToolsTargetId(),
            instanceId: tab.instanceId,
          }),
        );
        return;
      }
      if (request.url === "/workbench-tabs") {
        const activeInstanceId =
          "activeInstanceId" in input && typeof input.activeInstanceId === "string"
            ? input.activeInstanceId
            : null;
        sendJson(response, 200, { tabs: tabSummaries(input.sessionId, activeInstanceId) });
        return;
      }
      if (request.url === "/workbench-tab-open") {
        if (
          !("profileId" in input) ||
          typeof input.profileId !== "string" ||
          !/^[a-f0-9-]{36}$/.test(input.profileId) ||
          !("runId" in input) ||
          typeof input.runId !== "string" ||
          !("url" in input) ||
          typeof input.url !== "string"
        )
          throw new Error("Invalid tab open request");
        if (workspaceControls.get(input.sessionId)?.mode !== "agent") {
          sendJson(response, 409, { error: "workspace_control_not_granted" });
          return;
        }
        const safeUrl = browserUrl(input.url);
        const normalizedTarget = normalizeTabUrl(safeUrl);
        const current = sessionTabs(input.sessionId);
        const existing = current.find(
          ([, tab]) =>
            !tab.view.webContents.isCrashed() &&
            normalizeTabUrl(tab.view.webContents.getURL()) === normalizedTarget,
        );
        if (existing) {
          const [existingId, existingTab] = existing;
          if (existingTab.profileId !== input.profileId) throw new Error("Profile mismatch");
          transferTabOwnership(input.sessionId, existingId, input.runId);
          lastHeartbeat = Date.now();
          sendJson(response, 200, {
            reused: true,
            targetId: existingTab.view.webContents.getOrCreateDevToolsTargetId(),
            instanceId: existingTab.instanceId,
            tabs: tabSummaries(input.sessionId, existingTab.instanceId),
          });
          return;
        }
        if (current.length >= AGENT_MAX_TABS_PER_SESSION) {
          sendJson(response, 409, { error: "tab_limit_reached" });
          return;
        }
        const isBackground = visibleSessionId !== input.sessionId;
        const id = createTab("about:blank", input.sessionId, input.profileId, { background: isBackground });
        const created = tabs.get(id);
        if (!created) throw new Error("Missing tab");
        transferTabOwnership(input.sessionId, id, input.runId);
        lastHeartbeat = Date.now();
        sendJson(response, 200, {
          reused: false,
          targetId: created.view.webContents.getOrCreateDevToolsTargetId(),
          instanceId: created.instanceId,
          tabs: tabSummaries(input.sessionId, created.instanceId),
        });
        return;
      }
      if (request.url === "/workbench-tab-switch") {
        if (
          !("runId" in input) ||
          typeof input.runId !== "string" ||
          !("tabId" in input) ||
          typeof input.tabId !== "string"
        )
          throw new Error("Invalid tab switch request");
        if (workspaceControls.get(input.sessionId)?.mode !== "agent") {
          sendJson(response, 409, { error: "workspace_control_not_granted" });
          return;
        }
        const match = sessionTabs(input.sessionId).find(
          ([, tab]) => tab.instanceId === input.tabId && !tab.view.webContents.isCrashed(),
        );
        if (!match) {
          sendJson(response, 404, { error: "tab_not_found" });
          return;
        }
        const [matchId, matchTab] = match;
        transferTabOwnership(input.sessionId, matchId, input.runId);
        lastHeartbeat = Date.now();
        sendJson(response, 200, {
          targetId: matchTab.view.webContents.getOrCreateDevToolsTargetId(),
          instanceId: matchTab.instanceId,
          tabs: tabSummaries(input.sessionId, matchTab.instanceId),
        });
        return;
      }
      if (request.url === "/workbench-tab-close") {
        if (
          !("runId" in input) ||
          typeof input.runId !== "string" ||
          !("tabId" in input) ||
          typeof input.tabId !== "string"
        )
          throw new Error("Invalid tab close request");
        if (workspaceControls.get(input.sessionId)?.mode !== "agent") {
          sendJson(response, 409, { error: "workspace_control_not_granted" });
          return;
        }
        const current = sessionTabs(input.sessionId);
        const match = current.find(([, tab]) => tab.instanceId === input.tabId);
        if (!match) {
          sendJson(response, 404, { error: "tab_not_found" });
          return;
        }
        if (current.length <= 1) {
          sendJson(response, 409, { error: "cannot_close_last_tab" });
          return;
        }
        const [closingId, closingTab] = match;
        const remaining = current.filter(([id]) => id !== closingId);
        const closingWasActive =
          ownedTabs.get(input.sessionId) === closingId ||
          lastActive.get(input.sessionId) === closingId ||
          activeId === closingId;
        const fallback = remaining.at(-1);
        const keptId = closingWasActive
          ? fallback?.[0]
          : (ownedTabs.get(input.sessionId) ?? lastActive.get(input.sessionId) ?? fallback?.[0]);
        const nextEntry = remaining.find(([id]) => id === keptId) ?? fallback;
        if (!nextEntry) throw new Error("Missing remaining tab");
        const [nextId, nextTab] = nextEntry;
        if (closingWasActive) {
          transferTabOwnership(input.sessionId, nextId, input.runId);
        }
        closingTab.replacing = true;
        closingTab.owner = null;
        closingTab.view.webContents.close();
        lastHeartbeat = Date.now();
        sendJson(response, 200, {
          closedTabId: input.tabId,
          activeTab: {
            targetId: nextTab.view.webContents.getOrCreateDevToolsTargetId(),
            instanceId: nextTab.instanceId,
          },
          tabs: remaining.map(([, tab]) => ({
            id: tab.instanceId,
            title: (tab.view.webContents.getTitle() || "New Tab").slice(0, 120),
            url: tab.view.webContents.getURL().slice(0, 400),
            active: tab.instanceId === nextTab.instanceId,
          })),
        });
        return;
      }
      if (request.url === "/workbench-visibility") {
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            visible:
              bounds.visible &&
              visibleSessionId === input.sessionId &&
              tabs.get(activeId)?.browserSessionId === input.sessionId,
          }),
        );
        return;
      }
      if (request.url === "/workbench-control") {
        if (
          !("epoch" in input) ||
          !Number.isSafeInteger(input.epoch) ||
          Number(input.epoch) < 0 ||
          !("mode" in input) ||
          !["idle", "agent", "paused", "human", "quarantined"].includes(String(input.mode))
        )
          throw new Error("Invalid workspace control");
        const old = workspaceControls.get(input.sessionId);
        if (old && old.epoch > Number(input.epoch)) throw new Error("Stale workspace control");
        const mode = input.mode as WorkspaceControl["mode"];
        if (mode !== "agent") {
          const ownedTabId = ownedTabs.get(input.sessionId);
          const owned = ownedTabId !== undefined ? tabs.get(ownedTabId) : undefined;
          if (owned) {
            await owned.view.webContents.session.cookies.flushStore();
            owned.view.webContents.session.flushStorageData();
            owned.owner = null;
          }
          ownedTabs.delete(input.sessionId);
        }
        workspaceControls.set(input.sessionId, { epoch: Number(input.epoch), mode });
        layout();
        response.writeHead(204).end();
        return;
      }
      const browserSessionId = "browserSessionId" in input ? input.browserSessionId : null;
      const profileId = "profileId" in input ? input.profileId : null;
      const instanceId = "instanceId" in input ? input.instanceId : null;
      if (
        typeof browserSessionId !== "string" ||
        typeof profileId !== "string" ||
        typeof instanceId !== "string"
      )
        throw new Error("Missing workspace identity");
      if (ownedTabs.has(browserSessionId)) {
        response.writeHead(409).end();
        return;
      }
      const retained = [...tabs].find(
        ([, tab]) => tab.browserSessionId === browserSessionId && tab.instanceId === instanceId,
      );
      if (!retained || retained[1].owner !== null || retained[1].profileId !== profileId)
        throw new Error("Workspace must be restored before claim");
      if (workspaceControls.get(browserSessionId)?.mode !== "agent")
        throw new Error("Workspace control not granted");
      ownedTabs.set(browserSessionId, retained[0]);
      retained[1].owner = input.sessionId;
      lastHeartbeat = Date.now();
      layout();
      response.writeHead(204).end();
    } catch {
      trace.error();
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Bridge unavailable");
  await mkdir(path.dirname(bridgeFile), { recursive: true });
  await writeFile(
    bridgeFile,
    JSON.stringify({
      url: `http://127.0.0.1:${address.port}`,
      cdpUrl: `http://127.0.0.1:${cdpPort}`,
      token,
      pid: process.pid,
    }),
    { mode: 0o600 },
  );
  const timer = setInterval(() => {
    if (gatewayFence.owner) {
      for (const tab of tabs.values()) {
        if (!tab.profileId) continue;
        void tab.view.webContents.session.cookies.flushStore().catch(() => {});
        tab.view.webContents.session.flushStorageData();
      }
      if (Date.now() - lastHeartbeat > 12000) {
        for (const [id, control] of workspaceControls)
          if (control.mode === "agent") {
            desktopEvent("gateway.heartbeat_lost", id);
            workspaceControls.set(id, { ...control, mode: "quarantined" });
          }
        layout();
      }
    }
  }, 1000);
  app.on("before-quit", () => {
    quitting = true;
    activeNotifications.clear();
    clearInterval(timer);
    server.close();
    void rm(bridgeFile, { force: true });
  });
  app.on("second-instance", () => {
    window.show();
    window.focus();
    focusUi();
  });
  await uiView.webContents.loadURL(`${ui.replace(/\/$/, "")}#new`);
  focusUi(true);
}
app.on("window-all-closed", () => app.quit());
void start().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Desktop startup failed");
  app.exit(1);
});
