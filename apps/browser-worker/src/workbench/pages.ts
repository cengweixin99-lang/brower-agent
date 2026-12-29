import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Browser, chromium, type Page, WorkspacePage } from "@pba/browser/workbench";
import {
  AGENT_MAX_TABS_PER_SESSION,
  type BrowserControl,
  type BrowserSession,
  type Execution,
  normalizeTabUrl,
  type PageTab,
  RuntimeError,
} from "@pba/contracts/workbench";
import { context, emit, errorFields, newContext, span, traceHeaders } from "@pba/diagnostics";

import { diagnosePublicWebUrl, type PublicWebRejectionReason } from "./public-web.ts";

export type OriginDiagnosis =
  | { ok: true }
  | { ok: false; reason: PublicWebRejectionReason | "origin_not_in_allowlist" };

export type RestoreOutcome = "retained" | "recreated";
export interface RestoreOptions {
  skipNavigate?: boolean;
}

type Bridge = { url: string; token: string; cdpUrl: string };

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export class WorkspacePages {
  readonly pages = new Map<string, WorkspacePage>();
  readonly instances = new Map<string, string>();
  readonly profiles = new Map<string, Awaited<ReturnType<typeof chromium.launchPersistentContext>>>();
  readonly origins: string[];
  readonly ordinaryOrigins: string[];
  readonly chatUrls: string[];
  readonly chatgptOrigins: string[];
  readonly resourceOrigins: string[];
  readonly root: string;
  readonly home: string;
  readonly publicWeb: boolean;
  readonly ownerId = randomUUID();
  browser: Browser | undefined;
  bridge: Bridge | undefined;
  bridgeFile: string | undefined;
  private connecting: Promise<void> | null = null;
  private persisting: Promise<void> | null = null;
  private readonly routedPages = new WeakSet<Page>();
  private readonly crashWatched = new WeakSet<Page>();
  private readonly closeWatched = new WeakSet<Page>();
  private readonly targetIds = new WeakMap<Page, string>();
  private readonly sessionTabs = new Map<string, { instanceId: string; page: Page }[]>();
  constructor(
    root: string,
    origins: string[],
    ordinaryOrigins: string[] = [],
    chatUrls: string[] = [],
    chatgptOrigins: string[] = ["https://chatgpt.com"],
    resourceOrigins: string[] = [],
    home = "about:blank",
    publicWeb = false,
  ) {
    this.home = home;
    this.publicWeb = publicWeb;
    this.chatUrls = chatUrls;
    this.chatgptOrigins = chatgptOrigins;
    this.resourceOrigins = resourceOrigins;
    this.root = root;
    this.origins = origins;
    this.ordinaryOrigins = ordinaryOrigins;
  }
  async diagnoseOrigin(url: string): Promise<OriginDiagnosis> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, reason: "invalid_url" };
    }
    if (this.origins.includes(parsed.origin)) return { ok: true };
    if (!this.publicWeb) return { ok: false, reason: "origin_not_in_allowlist" };
    return diagnosePublicWebUrl(url, { proxyFakeIp: process.env.PBA_BROWSER_PROXY_FAKE_IP === "true" });
  }
  async allows(url: string): Promise<boolean> {
    return (await this.diagnoseOrigin(url)).ok;
  }
  async initialize(bridgeFile?: string) {
    this.bridgeFile = bridgeFile;
  }
  async connect(): Promise<void> {
    if (!this.bridgeFile) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.connectOnce().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }
  private async connectOnce(): Promise<void> {
    if (!this.bridgeFile) return;
    const raw: unknown = JSON.parse(await readFile(this.bridgeFile, "utf8"));
    if (
      !raw ||
      typeof raw !== "object" ||
      !("url" in raw) ||
      !("token" in raw) ||
      !("cdpUrl" in raw) ||
      typeof raw.url !== "string" ||
      typeof raw.token !== "string" ||
      typeof raw.cdpUrl !== "string"
    )
      throw new Error("Invalid desktop bridge");
    for (const value of [raw.url, raw.cdpUrl])
      if (new URL(value).hostname !== "127.0.0.1") throw new Error("Bridge must be local");
    if (this.bridge?.token === raw.token && this.browser?.isConnected()) {
      await this.post("/ping", {});
      return;
    }
    await this.browser?.close().catch(() => {});
    this.pages.clear();
    this.instances.clear();
    this.bridge = { url: raw.url, token: raw.token, cdpUrl: raw.cdpUrl };
    await this.post("/workbench-attach", { sessionId: "gateway", ownerId: this.ownerId, pid: process.pid });
    const cdpUrl = raw.cdpUrl;
    this.browser = await span("gateway", "browser.connect", {}, () =>
      chromium.connectOverCDP(cdpUrl, { timeout: 5000 }),
    );
  }
  async post(path: string, body: unknown) {
    if (!this.bridge) throw new Error("Desktop unavailable");
    const bridge = this.bridge;
    return span("gateway", `desktop POST ${path}`, {}, async () => {
      const response = await fetch(`${bridge.url}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bridge.token}`,
          ...traceHeaders(),
          "content-type": "application/json",
          "x-workbench-owner": this.ownerId,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      emit("gateway", "desktop.response", response.ok ? "info" : "error", { statusCode: response.status });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
        if (
          typeof body?.error === "string" &&
          [
            "tab_limit_reached",
            "tab_not_found",
            "cannot_close_last_tab",
            "workspace_control_not_granted",
          ].includes(body.error)
        ) {
          throw new RuntimeError(body.error, response.status);
        }
        throw new Error(`desktop_${response.status}`);
      }
      return response;
    });
  }
  private async ensureRouted(page: Page): Promise<void> {
    if (this.routedPages.has(page)) return;
    this.routedPages.add(page);
    await withTimeout(
      page.route("**/*", async (route) => {
        try {
          const request = route.request();
          const url = new URL(request.url());
          if (await this.allows(url.href)) {
            await route.continue().catch(() => {});
            return;
          }
          if (!this.resourceOrigins.includes(url.origin)) {
            await route.abort().catch(() => {});
            return;
          }
          if (url.origin === "https://vcf.bing.com") {
            const bing = ["https://cn.bing.com", "https://www.bing.com"];
            if (
              url.pathname !== "/bd/verify" ||
              request.method() !== "GET" ||
              !["fetch", "xhr"].includes(request.resourceType()) ||
              request.frame() !== page.mainFrame() ||
              !bing.includes(new URL(page.url()).origin)
            ) {
              await route.abort().catch(() => {});
              return;
            }
          }
          await route.continue().catch(() => {});
        } catch {
          await route.abort().catch(() => {});
        }
      }),
      5000,
      "route_attach_timeout",
    );
  }
  evict(sessionId: string): void {
    this.pages.delete(sessionId);
    this.instances.delete(sessionId);
    if (!this.bridgeFile) {
      const remaining = (this.sessionTabs.get(sessionId) ?? []).filter((entry) => !entry.page.isClosed());
      if (remaining.length > 0) this.sessionTabs.set(sessionId, remaining);
      else this.sessionTabs.delete(sessionId);
    }
  }
  private bindActivePage(sessionId: string, page: Page, instanceId: string): WorkspacePage {
    const workspace = new WorkspacePage(
      page,
      this.chatUrls,
      this.chatgptOrigins,
      (event, work) => span("gateway", event, {}, work),
      (url) => this.allows(url),
    );
    if (!this.crashWatched.has(page)) {
      this.crashWatched.add(page);
      const lifecycle = context() ?? newContext({ sessionId });
      page.on("crash", () => {
        emit("gateway", "page.crashed", "error", {}, lifecycle);
        if (this.pages.get(sessionId)?.page === page) {
          this.evict(sessionId);
        } else if (this.instances.get(sessionId) === instanceId) {
          this.instances.delete(sessionId);
        }
      });
    }
    if (!this.closeWatched.has(page)) {
      this.closeWatched.add(page);
      page.on("close", () => {
        if (this.pages.get(sessionId)?.page === page) {
          this.evict(sessionId);
        }
      });
    }
    this.pages.set(sessionId, workspace);
    this.instances.set(sessionId, instanceId);
    return workspace;
  }
  async listTabs(sessionId: string): Promise<PageTab[]> {
    const activeId = this.instances.get(sessionId) ?? null;
    if (this.bridgeFile) {
      if (this.browser?.isConnected()) {
        try {
          const response = await this.post("/workbench-tabs", {
            sessionId,
            activeInstanceId: activeId,
          });
          const payload = (await response.json()) as { tabs?: PageTab[] };
          if (Array.isArray(payload.tabs)) return payload.tabs.slice(0, AGENT_MAX_TABS_PER_SESSION);
        } catch {
          /* Fall back to active workspace page below. */
        }
      }
      const active = this.pages.get(sessionId);
      if (!active || active.page.isClosed() || !activeId) return [];
      const title = await active.page.title().catch(() => "");
      return [
        {
          id: activeId,
          title: (title || "Current Tab").slice(0, 120),
          url: active.page.url().slice(0, 400),
          active: true,
        },
      ];
    }
    const entries = (this.sessionTabs.get(sessionId) ?? []).filter((entry) => !entry.page.isClosed());
    this.sessionTabs.set(sessionId, entries);
    const tabs: PageTab[] = [];
    for (const entry of entries.slice(0, AGENT_MAX_TABS_PER_SESSION)) {
      const title = await entry.page.title().catch(() => "");
      tabs.push({
        id: entry.instanceId,
        title: (title || "New Tab").slice(0, 120),
        url: entry.page.url().slice(0, 400),
        active: entry.instanceId === activeId,
      });
    }
    return tabs;
  }
  async openTab(
    e: Execution,
    url: string,
  ): Promise<{ reused: boolean; instanceId: string; url: string; title: string; tabs: PageTab[] }> {
    const sessionId = e.session.id;
    if (this.bridgeFile) {
      if (!this.browser?.isConnected()) throw new RuntimeError("browser_reconnecting");
      const response = await this.post("/workbench-tab-open", {
        sessionId,
        profileId: e.session.profileId,
        runId: e.run.id,
        url,
      });
      const payload = (await response.json()) as {
        reused: boolean;
        targetId: string;
        instanceId: string;
        tabs: PageTab[];
      };
      const page = await this.target(payload.targetId);
      await this.ensureRouted(page);
      this.bindActivePage(sessionId, page, payload.instanceId);
      if (!payload.reused) {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10000 });
      }
      const finalUrl = page.url();
      const finalTitle = (await page.title().catch(() => "")).slice(0, 120);
      const tabs = await this.listTabs(sessionId);
      return {
        reused: payload.reused,
        instanceId: payload.instanceId,
        url: finalUrl,
        title: finalTitle,
        tabs,
      };
    }
    const entries = (this.sessionTabs.get(sessionId) ?? []).filter((entry) => !entry.page.isClosed());
    this.sessionTabs.set(sessionId, entries);
    const normalizedTarget = normalizeTabUrl(url);
    const existing = entries.find((entry) => normalizeTabUrl(entry.page.url()) === normalizedTarget);
    if (existing) {
      this.bindActivePage(sessionId, existing.page, existing.instanceId);
      const finalTitle = (await existing.page.title().catch(() => "")).slice(0, 120);
      return {
        reused: true,
        instanceId: existing.instanceId,
        url: existing.page.url(),
        title: finalTitle,
        tabs: await this.listTabs(sessionId),
      };
    }
    if (entries.length >= AGENT_MAX_TABS_PER_SESSION) throw new RuntimeError("tab_limit_reached");
    const browserContext = this.profiles.get(e.session.profileId);
    if (!browserContext) throw new RuntimeError("session_lost");
    const page = await browserContext.newPage();
    const instanceId = randomUUID();
    try {
      await this.ensureRouted(page);
      entries.push({ instanceId, page });
      this.sessionTabs.set(sessionId, entries);
      this.bindActivePage(sessionId, page, instanceId);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 10000 });
    } catch (error) {
      const idx = entries.findIndex((entry) => entry.instanceId === instanceId);
      if (idx >= 0) entries.splice(idx, 1);
      await page.close().catch(() => {});
      const fallback = entries.at(-1);
      if (fallback) this.bindActivePage(sessionId, fallback.page, fallback.instanceId);
      throw error;
    }
    const finalTitle = (await page.title().catch(() => "")).slice(0, 120);
    return {
      reused: false,
      instanceId,
      url: page.url(),
      title: finalTitle,
      tabs: await this.listTabs(sessionId),
    };
  }
  async switchTab(
    e: Execution,
    tabId: string,
  ): Promise<{ instanceId: string; url: string; title: string; tabs: PageTab[] }> {
    const sessionId = e.session.id;
    if (this.bridgeFile) {
      if (!this.browser?.isConnected()) throw new RuntimeError("browser_reconnecting");
      const response = await this.post("/workbench-tab-switch", {
        sessionId,
        runId: e.run.id,
        tabId,
      });
      const payload = (await response.json()) as {
        targetId: string;
        instanceId: string;
        tabs: PageTab[];
      };
      const page = await this.target(payload.targetId);
      await this.ensureRouted(page);
      this.bindActivePage(sessionId, page, payload.instanceId);
      const title = (await page.title().catch(() => "")).slice(0, 120);
      return { instanceId: payload.instanceId, url: page.url(), title, tabs: payload.tabs };
    }
    const entries = (this.sessionTabs.get(sessionId) ?? []).filter((entry) => !entry.page.isClosed());
    this.sessionTabs.set(sessionId, entries);
    const match = entries.find((entry) => entry.instanceId === tabId);
    if (!match) throw new RuntimeError("tab_not_found", 404);
    this.bindActivePage(sessionId, match.page, match.instanceId);
    const title = (await match.page.title().catch(() => "")).slice(0, 120);
    return {
      instanceId: match.instanceId,
      url: match.page.url(),
      title,
      tabs: await this.listTabs(sessionId),
    };
  }
  async closeTab(
    e: Execution,
    tabId: string,
  ): Promise<{ closedTabId: string; activeInstanceId: string; url: string; title: string; tabs: PageTab[] }> {
    const sessionId = e.session.id;
    if (this.bridgeFile) {
      if (!this.browser?.isConnected()) throw new RuntimeError("browser_reconnecting");
      const response = await this.post("/workbench-tab-close", {
        sessionId,
        runId: e.run.id,
        tabId,
      });
      const payload = (await response.json()) as {
        closedTabId: string;
        activeTab: { targetId: string; instanceId: string };
        tabs: PageTab[];
      };
      if (this.instances.get(sessionId) !== payload.activeTab.instanceId) {
        const page = await this.target(payload.activeTab.targetId);
        await this.ensureRouted(page);
        this.bindActivePage(sessionId, page, payload.activeTab.instanceId);
      }
      const active = this.pages.get(sessionId);
      const url = active?.page.url() ?? "about:blank";
      const title = active ? (await active.page.title().catch(() => "")).slice(0, 120) : "";
      return {
        closedTabId: payload.closedTabId,
        activeInstanceId: payload.activeTab.instanceId,
        url,
        title,
        tabs: payload.tabs,
      };
    }
    const entries = (this.sessionTabs.get(sessionId) ?? []).filter((entry) => !entry.page.isClosed());
    this.sessionTabs.set(sessionId, entries);
    const matchIndex = entries.findIndex((entry) => entry.instanceId === tabId);
    if (matchIndex < 0) throw new RuntimeError("tab_not_found", 404);
    if (entries.length <= 1) throw new RuntimeError("cannot_close_last_tab", 409);
    const [closing] = entries.splice(matchIndex, 1);
    const closingWasActive = this.instances.get(sessionId) === tabId;
    await closing?.page.close().catch(() => {});
    const activeEntry = closingWasActive
      ? entries.at(-1)
      : (entries.find((entry) => entry.instanceId === this.instances.get(sessionId)) ?? entries.at(-1));
    if (!activeEntry) throw new RuntimeError("session_lost");
    if (closingWasActive) this.bindActivePage(sessionId, activeEntry.page, activeEntry.instanceId);
    const title = (await activeEntry.page.title().catch(() => "")).slice(0, 120);
    return {
      closedTabId: tabId,
      activeInstanceId: activeEntry.instanceId,
      url: activeEntry.page.url(),
      title,
      tabs: await this.listTabs(sessionId),
    };
  }
  async healthy(sessionId: string): Promise<boolean> {
    const workspace = this.pages.get(sessionId);
    if (!workspace || workspace.page.isClosed() || !this.instances.has(sessionId)) {
      if (workspace?.page.isClosed()) this.evict(sessionId);
      return false;
    }
    if (this.bridgeFile) {
      if (!this.browser?.isConnected()) return false;
      const response = await this.post("/workbench-snapshot", {
        sessionId,
        instanceId: this.instances.get(sessionId),
      });
      const state = (await response.json()) as { instanceId: string | null; crashed: boolean };
      const ok = !state.crashed && state.instanceId === this.instances.get(sessionId);
      if (!ok) this.evict(sessionId);
      return ok;
    }
    return true;
  }
  private async probeTargetId(candidate: Page): Promise<string | null> {
    const cached = this.targetIds.get(candidate);
    if (cached) return cached;
    if (candidate.isClosed()) return null;
    let cdp: Awaited<ReturnType<ReturnType<Page["context"]>["newCDPSession"]>> | null = null;
    try {
      cdp = await withTimeout(candidate.context().newCDPSession(candidate), 1500, "cdp_attach_timeout");
      const info = await withTimeout(cdp.send("Target.getTargetInfo"), 1500, "cdp_target_info_timeout");
      const id = info.targetInfo.targetId;
      if (id) this.targetIds.set(candidate, id);
      return id ?? null;
    } catch {
      return null;
    } finally {
      if (cdp) void cdp.detach().catch(() => {});
    }
  }
  async target(targetId: string) {
    const deadline = performance.now() + 8000;
    const stalled = new WeakSet<Page>();
    while (performance.now() < deadline) {
      const candidates = (this.browser?.contexts().flatMap((c) => c.pages()) ?? []).toReversed();
      for (const candidate of candidates) {
        if (candidate.isClosed()) continue;
        if (this.targetIds.get(candidate) === targetId) return candidate;
      }
      for (const candidate of candidates) {
        if (candidate.isClosed() || this.targetIds.has(candidate) || stalled.has(candidate)) continue;
        const started = performance.now();
        const id = await this.probeTargetId(candidate);
        if (id === targetId) return candidate;
        if (!id && performance.now() - started >= 1400) stalled.add(candidate);
      }
      await delay(100);
    }
    throw new Error("desktop_page_missing");
  }
  async restore(
    session: BrowserSession,
    options?: RestoreOptions,
  ): Promise<{ page: WorkspacePage; instanceId: string; outcome: RestoreOutcome }> {
    const existing = this.pages.get(session.id);
    const existingId = this.instances.get(session.id);
    if (existing && existingId && (await this.healthy(session.id))) {
      // The durable attach may have raced with start/stop. Reuse the already
      // attached target, but discard observations bound to the previous lease.
      const page = new WorkspacePage(
        existing.page,
        this.chatUrls,
        this.chatgptOrigins,
        (event, work) => span("gateway", event, {}, work),
        (url) => this.allows(url),
      );
      this.pages.set(session.id, page);
      emit(
        "gateway",
        "session.restore",
        "info",
        { attributes: { outcome: "retained" } },
        context() ?? newContext({ sessionId: session.id }),
      );
      return { page, instanceId: existingId, outcome: "retained" };
    }
    let page: Page;
    let instanceId: string;
    if (this.bridgeFile) {
      if (!this.browser?.isConnected()) throw new Error("Desktop disconnected");
      const response = await this.post("/workbench-page", {
        sessionId: session.id,
        profileId: session.profileId,
        instanceId: session.instanceId,
      });
      const target = (await response.json()) as { targetId: string; instanceId: string };
      page = await this.target(target.targetId);
      instanceId = target.instanceId;
    } else {
      for (const old of this.sessionTabs.get(session.id) ?? []) await old.page.close().catch(() => {});
      this.sessionTabs.delete(session.id);
      await existing?.page.close().catch(() => {});
      this.pages.delete(session.id);
      this.instances.delete(session.id);
      let context = this.profiles.get(session.profileId);
      if (!context) {
        await mkdir(this.root, { recursive: true });
        context = await span("gateway", "browser.launch", { sessionId: session.id }, () =>
          chromium.launchPersistentContext(join(this.root, session.profileId), {
            channel: "chromium",
            headless: true,
            viewport: { width: 1280, height: 800 },
            serviceWorkers: "block",
            acceptDownloads: false,
          }),
        );
        this.profiles.set(session.profileId, context);
        context.on("close", () => {
          if (this.profiles.get(session.profileId) === context) this.profiles.delete(session.profileId);
        });
        const saved = await readFile(join(this.root, `${session.profileId}.cookies.json`), "utf8").catch(
          () => null,
        );
        if (saved) await context.addCookies(JSON.parse(saved) as Awaited<ReturnType<typeof context.cookies>>);
      }
      page = await context.newPage();
      instanceId = randomUUID();
    }
    const recreated = session.instanceId !== null && session.instanceId !== instanceId;
    const outcome: RestoreOutcome = recreated ? "recreated" : "retained";
    const skippedNavigation = recreated && options?.skipNavigate === true;
    const lifecycle = context() ?? newContext({ sessionId: session.id });
    try {
      await this.ensureRouted(page);
      if (
        recreated &&
        !skippedNavigation &&
        session.url.startsWith("http") &&
        (await this.allows(session.url))
      ) {
        await page
          .goto(session.url, { waitUntil: "domcontentloaded", timeout: 10_000 })
          .catch((navError: unknown) => {
            if (page.isClosed()) throw navError;
            emit("gateway", "session.restore.nav_failed", "error", errorFields(navError), lifecycle);
          });
      } else if (
        session.instanceId === null &&
        page.url().startsWith("about:blank") &&
        this.origins.includes(new URL(this.home).origin)
      ) {
        await page.goto(this.home, { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
      } else if (page.url().startsWith("about:blank#")) {
        await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5000 }).catch(() => {});
      }
    } catch (error) {
      // Keep one target per workspace across failed restoration attempts. A
      // native target is owned by Electron and reused by /workbench-page.
      if (!this.bridgeFile) await page.close().catch(() => {});
      throw error;
    }
    if (!this.bridgeFile) this.sessionTabs.set(session.id, [{ instanceId, page }]);
    const workspace = this.bindActivePage(session.id, page, instanceId);
    emit(
      "gateway",
      "session.restore",
      "info",
      {
        attributes: {
          outcome,
          ...(skippedNavigation ? { warning: true } : {}),
        },
      },
      lifecycle,
    );
    return { page: workspace, instanceId, outcome };
  }
  async acquire(e: Execution): Promise<WorkspacePage> {
    if (
      !(await span("gateway", "session.health", { sessionId: e.session.id }, () =>
        this.healthy(e.session.id),
      ))
    )
      throw new Error("browser_reconnecting");
    if (this.bridgeFile) {
      await this.control(e, "agent");
      await this.post("/claim", {
        sessionId: e.run.id,
        browserSessionId: e.session.id,
        profileId: e.session.profileId,
        instanceId: this.instances.get(e.session.id),
      });
    }
    const page = this.pages.get(e.session.id);
    if (!page) throw new Error("browser_reconnecting");
    return page;
  }
  async persist() {
    if (this.persisting) return this.persisting;
    this.persisting = this.persistOnce().finally(() => {
      this.persisting = null;
    });
    return this.persisting;
  }
  private async persistOnce() {
    // Local, ignored Profile material only. Never put authentication data in DB,
    // tool results, logs or version control. Native partitions flush in Electron.
    for (const [id, context] of this.profiles) {
      const file = join(this.root, `${id}.cookies.json`);
      const cookies = await context.cookies();
      await writeFile(`${file}.tmp`, JSON.stringify(cookies), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
    }
  }
  async visible(e: Execution): Promise<boolean> {
    if (!this.bridgeFile) return true;
    const response = await this.post("/workbench-visibility", { sessionId: e.session.id });
    return ((await response.json()) as { visible: boolean }).visible === true;
  }
  async control(e: Execution, mode: BrowserControl): Promise<void> {
    await this.controlSession(e.session, e.lease.epoch, mode);
  }
  async controlSession(session: BrowserSession, epoch: number, mode: BrowserControl) {
    if (this.bridgeFile)
      await this.post("/workbench-control", {
        sessionId: session.id,
        profileId: session.profileId,
        epoch,
        mode,
      });
  }
  async close() {
    this.sessionTabs.clear();
    for (const profile of this.profiles.values()) await profile.close();
    await this.browser?.close();
  }
}
