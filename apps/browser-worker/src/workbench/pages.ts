import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Browser, chromium, type Page, WorkspacePage } from "@pba/browser/workbench";
import type { BrowserControl, BrowserSession, Execution } from "@pba/contracts/workbench";
import { context, emit, newContext, span, traceHeaders } from "@pba/diagnostics";

import { publicWebUrl } from "./public-web.ts";

type Bridge = { url: string; token: string; cdpUrl: string };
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
  async allows(url: string): Promise<boolean> {
    return (
      this.origins.includes(new URL(url).origin) ||
      (this.publicWeb && (await publicWebUrl(url, process.env.PBA_BROWSER_PROXY_FAKE_IP === "true")))
    );
  }
  async initialize(bridgeFile?: string) {
    this.bridgeFile = bridgeFile;
  }
  async connect(): Promise<void> {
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
      if (!response.ok) throw new Error(`desktop_${response.status}`);
      return response;
    });
  }
  async healthy(sessionId: string) {
    const workspace = this.pages.get(sessionId);
    if (!workspace || workspace.page.isClosed() || !this.instances.has(sessionId)) return false;
    if (this.bridgeFile) {
      if (!this.browser?.isConnected()) return false;
      const response = await this.post("/workbench-snapshot", {
        sessionId,
        instanceId: this.instances.get(sessionId),
      });
      const state = (await response.json()) as { instanceId: string | null; crashed: boolean };
      return !state.crashed && state.instanceId === this.instances.get(sessionId);
    }
    return true;
  }
  async target(targetId: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      for (const candidate of this.browser?.contexts().flatMap((c) => c.pages()) ?? []) {
        if (candidate.isClosed()) continue;
        const cdp = await candidate.context().newCDPSession(candidate);
        try {
          if ((await cdp.send("Target.getTargetInfo")).targetInfo.targetId === targetId) return candidate;
        } finally {
          await cdp.detach();
        }
      }
      await delay(100);
    }
    throw new Error("desktop_page_missing");
  }
  async restore(session: BrowserSession): Promise<{ page: WorkspacePage; instanceId: string }> {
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
      return { page, instanceId: existingId };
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
    try {
      await page.route("**/*", async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (await this.allows(url.href)) return route.continue();
        if (!this.resourceOrigins.includes(url.origin)) return route.abort();
        if (url.origin === "https://vcf.bing.com") {
          const bing = ["https://cn.bing.com", "https://www.bing.com"];
          if (
            url.pathname !== "/bd/verify" ||
            request.method() !== "GET" ||
            !["fetch", "xhr"].includes(request.resourceType()) ||
            request.frame() !== page.mainFrame() ||
            !bing.includes(new URL(page.url()).origin)
          )
            return route.abort();
        }
        return route.continue();
      });
      const recreated = session.instanceId !== null && session.instanceId !== instanceId;
      if (recreated && session.url.startsWith("http") && (await this.allows(session.url)))
        await page.goto(session.url, { waitUntil: "domcontentloaded", timeout: 5000 });
      else if (
        session.instanceId === null &&
        page.url().startsWith("about:blank") &&
        this.origins.includes(new URL(this.home).origin)
      )
        await page.goto(this.home, { waitUntil: "domcontentloaded", timeout: 5000 }).catch(() => {});
      else if (page.url().startsWith("about:blank#")) await page.goto("about:blank");
    } catch (error) {
      // Keep one target per workspace across failed restoration attempts. A
      // native target is owned by Electron and reused by /workbench-page.
      if (!this.bridgeFile) await page.close().catch(() => {});
      throw error;
    }
    const workspace = new WorkspacePage(
      page,
      this.chatUrls,
      this.chatgptOrigins,
      (event, work) => span("gateway", event, {}, work),
      (url) => this.allows(url),
    );
    const lifecycle = context() ?? newContext({ sessionId: session.id });
    page.on("crash", () => {
      emit("gateway", "page.crashed", "error", {}, lifecycle);
      this.instances.delete(session.id);
    });
    this.pages.set(session.id, workspace);
    this.instances.set(session.id, instanceId);
    emit(
      "gateway",
      "session.restore",
      "info",
      {
        attributes: {
          outcome: session.instanceId && session.instanceId !== instanceId ? "recreated" : "retained",
        },
      },
      lifecycle,
    );
    return { page: workspace, instanceId };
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
    for (const profile of this.profiles.values()) await profile.close();
    await this.browser?.close();
  }
}
