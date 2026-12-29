import "./environment.ts";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ActionBinding,
  BrowserAction,
  Execution,
  FormPlan,
  PageState,
  TaskContract,
} from "@pba/contracts/workbench";
import { RuntimeError } from "@pba/contracts/workbench";
import type { Frame, Page } from "playwright";
import { captureAriaSnapshot, fuseAriaSnapshot } from "./a11y.ts";
import {
  acceptedAttachments,
  applicationBaseline,
  applicationForm,
  applicationReceipt,
  type UploadPayload,
} from "./application.ts";
import { readArticle } from "./article.ts";
import { ChatPage } from "./chat-page.ts";
import { chatgptSendSelector } from "./chatgpt-page.ts";
import {
  controlDescriptor,
  fieldKey,
  fieldValueMatches,
  greenhouseToggle,
  readControlState,
  verifyForm,
  WrittenFields,
} from "./forms.ts";
import { interactionFacts } from "./interaction-facts.ts";
import { ObservationError, PageObservations } from "./observations.ts";
import { type BatchNodeItem, inspectFrameBatch } from "./observe-batch.ts";
import { moveAgentPointer, visibleClickPosition } from "./pointer.ts";
import { recruitControl, recruitFieldName } from "./recruit-form.ts";
import { scrollPage } from "./scroll.ts";
import {
  SearchVerificationError,
  searchEvidence,
  searchExpectation,
  searchNavigation,
  submitSearch,
  verifiedSearchResult,
  waitForSearchResults,
} from "./search-results.ts";
import { submissionTarget } from "./submission.ts";

export type { Browser, Page } from "playwright";
export { chromium } from "playwright";
export { SearchVerificationError } from "./search-results.ts";

export type HandoffGateKind = "login_qr" | "login_form" | "human_verify" | "app_redirect" | "none";

export interface ScreenshotAnnotation {
  index: number;
  elementId: string;
  role: string;
  name: string;
}

// Self-contained DOM helper serialized into the page by Playwright.
function resolveFileInput(node: Element): HTMLInputElement | null {
  if (node instanceof HTMLInputElement) return node.type === "file" ? node : null;
  if (node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) return null;
  if (node instanceof HTMLLabelElement && node.control instanceof HTMLInputElement)
    return node.control.type === "file" ? node.control : null;
  const inner = node.querySelectorAll<HTMLInputElement>('input[type="file"]');
  if (inner.length === 1) return inner[0] ?? null;
  let parent = node.parentElement;
  for (let depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
    if (parent.matches("form,main,section,article,body,html")) break;
    if (parent.querySelectorAll('input:not([type="file"]):not([type="hidden"]),textarea,select').length > 0)
      break;
    const nearby = parent.querySelectorAll<HTMLInputElement>('input[type="file"]');
    if (nearby.length === 1) return nearby[0] ?? null;
  }
  return null;
}

function hasFileInputTarget(node: Element): boolean {
  if (node instanceof HTMLInputElement) return node.type === "file";
  if (node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) return false;
  if (node instanceof HTMLLabelElement && node.control instanceof HTMLInputElement)
    return node.control.type === "file";
  if (node.querySelectorAll('input[type="file"]').length === 1) return true;
  let parent = node.parentElement;
  for (let depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
    if (parent.matches("form,main,section,article,body,html")) break;
    if (parent.querySelectorAll('input:not([type="file"]):not([type="hidden"]),textarea,select').length > 0)
      break;
    if (parent.querySelectorAll('input[type="file"]').length === 1) return true;
  }
  return false;
}

function isUploadTriggerElement(node: Element, label: string): boolean {
  if (
    node instanceof HTMLInputElement ||
    node instanceof HTMLTextAreaElement ||
    node instanceof HTMLSelectElement
  )
    return false;
  return /上传|更新|替换|重新上传|导入|选择文件|附件|简历|upload|replace|attach|choose file|select file|resume|cv/i.test(
    label,
  );
}

// A workspace is a page group, not a login profile and not a Run.
export interface HandoffPageStatus {
  url: string;
  title: string;
  requiresLogin: boolean;
  hasQrCode: boolean;
  hasPasswordInput: boolean;
  loginError: string | null;
  gateKind: HandoffGateKind;
  screenshot: string | null;
  qrScreenshot: string | null;
  mimeType: "image/jpeg";
}

function classifyHumanVerifyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (
      /^(challenges\.cloudflare\.com|captcha\.|tcaptcha\.|baxia\.)/i.test(parsed.hostname) ||
      /(?:geetest|hcaptcha|recaptcha)/i.test(parsed.hostname)
    )
      return true;
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    return /\/(captcha|challenge|punish|wafverify|tcaptcha|baxia|human[-_]?verify)/i.test(pathAndQuery);
  } catch {
    return false;
  }
}

export function classifyLoginUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (/^(passport|login|signin|auth|sso|account)\./i.test(parsed.hostname)) return true;
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    return /\/(login|signin|sign-in|passport|oauth|verify|captcha|challenge|havanaone)/i.test(pathAndQuery);
  } catch {
    return false;
  }
}

export class WorkspacePage {
  readonly page: Page;
  readonly observations: PageObservations;
  readonly chat: ChatPage;
  readonly written = new WrittenFields();
  formPlan: FormPlan | undefined;
  task: TaskContract | undefined;
  upload: UploadPayload | undefined;
  currentPage: PageState | undefined;
  private runId = "";
  private clearFill = (): void => this.written.clear();
  readonly allowsNavigation: (url: string) => Promise<boolean>;
  readonly trace: <T>(event: string, work: () => Promise<T>) => Promise<T>;
  constructor(
    page: Page,
    chatUrls: string[] = [],
    chatgptOrigins: string[] = ["https://chatgpt.com"],
    trace: <T>(event: string, work: () => Promise<T>) => Promise<T> = (_event, work) => work(),
    allowsNavigation: (url: string) => Promise<boolean> = async () => true,
  ) {
    this.trace = trace;
    this.allowsNavigation = allowsNavigation;
    this.chat = new ChatPage(page, chatUrls, chatgptOrigins);
    this.page = page;
    this.observations = new PageObservations(page, randomUUID(), true);
    const navigated = (frame: Frame) => {
      if (frame === page.mainFrame()) this.clearFill();
    };
    page.on("framenavigated", navigated);
    page.once("close", () => {
      page.off("framenavigated", navigated);
      this.clearFill();
    });
  }
  // Readiness is a read-only browser concern, not another model turn. Keep one
  // deadline across re-captures and check revocation while holding the serial lane.
  async readyChat(assertActive: () => Promise<unknown>, deadline = performance.now() + 10000) {
    for (;;) {
      await assertActive();
      const chat = await this.chat.snapshot();
      await assertActive();
      if (chat?.status !== "loading" || performance.now() >= deadline) return chat;
      await delay(Math.min(250, Math.max(0, deadline - performance.now())));
    }
  }
  async observe(e: Execution, assertActive: () => Promise<unknown> = async () => {}): Promise<PageState> {
    if (this.runId !== e.run.id) {
      this.clearFill();
      this.runId = e.run.id;
    }
    const deadline = performance.now() + 10000;
    const identity = {
      workspaceId: e.run.workspaceId,
      runId: e.run.id,
      sessionId: e.session.id,
      executionEpoch: e.run.epoch,
    };
    const capture = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.trace("observation.capture", () => this.observations.capture(identity));
        } catch (cause) {
          if (
            !(cause instanceof ObservationError) ||
            !["observation_changed", "observation_unavailable"].includes(cause.message) ||
            this.page.isClosed()
          )
            throw cause;
          await assertActive();
          if (this.page.url().startsWith("chrome-error:")) throw new RuntimeError("page_load_failed");
          if (performance.now() >= deadline) throw new RuntimeError("page_observation_unstable");
          // A new-chat pushState or frame replacement can invalidate a read.
          // Retry observation only, never the preceding submitted action.
          await delay(Math.min(500, 100 * (attempt + 1)));
        }
      }
    };
    for (;;) {
      await this.trace("observation.readiness", () => this.readyChat(assertActive, deadline));
      // Capture fresh element references AFTER readiness; a skeleton snapshot
      // cannot be reused after hydration installs or replaces the composer.
      const { snapshot } = await capture();
      const chat = await this.chat.snapshot();
      await assertActive();
      if (chat?.status === "loading" && performance.now() < deadline) continue;
      const p = snapshot.observation;
      const article = !chat
        ? await this.page
            .evaluate(() => {
              const candidates = [...document.querySelectorAll("main,[role=main],article,#content")].filter(
                (el): el is HTMLElement =>
                  el instanceof HTMLElement &&
                  el.getClientRects().length > 0 &&
                  getComputedStyle(el).visibility === "visible",
              );
              let best = "";
              for (const candidate of candidates) {
                // biome-ignore lint/performance/useDomNodeTextContent: Read only rendered article text.
                const text = candidate.innerText;
                if (text.trim().length > best.trim().length) best = text;
              }
              return best.trim() ? best : null;
            })
            .catch(() => null)
        : null;
      const elements: PageState["elements"] = p.elements.map((el) => ({
        name: el.name,
        role: el.role,
        ...(el.href ? { href: el.href } : {}),
        value: null,
        target: {
          observationId: p.observationId,
          documentId: p.documentId,
          frameId: el.frameId,
          elementId: el.elementId,
        },
      }));
      const byFrame = new Map<
        string,
        { items: BatchNodeItem[]; byIndex: Map<number, PageState["elements"][number]> }
      >();
      for (const field of elements) {
        const index = Number(field.target.elementId.slice("element-".length));
        if (!Number.isSafeInteger(index) || index < 0) continue;
        let bucket = byFrame.get(field.target.frameId);
        if (!bucket) {
          bucket = { items: [], byIndex: new Map() };
          byFrame.set(field.target.frameId, bucket);
        }
        bucket.items.push({ index, role: field.role, name: field.name });
        bucket.byIndex.set(index, field);
      }

      const [frameResults, ariaTree] = await Promise.all([
        this.trace("observation.batch", () =>
          Promise.all(
            [...byFrame.entries()].map(async ([frameId, bucket]) => ({
              bucket,
              rows: await this.observations.evaluateFrameNodes(frameId, inspectFrameBatch, {
                items: bucket.items,
                includeControls: !chat,
              }),
            })),
          ),
        ),
        !chat ? this.trace("observation.a11y", () => captureAriaSnapshot(this.page)) : Promise.resolve(null),
      ]);

      const verifyWritten: Array<{ field: PageState["elements"][number]; key: string }> = [];
      for (const { bucket, rows } of frameResults) {
        if (!rows) continue;
        for (const row of rows) {
          const field = bucket.byIndex.get(row.index);
          if (!field) continue;
          if (row.a11y) field.a11y = row.a11y;
          if (row.secret) continue;
          if (row.name !== undefined) field.name = row.name;
          if (row.control) {
            field.control = row.control;
            const key = fieldKey(field.target.frameId, row.control);
            if (this.written.has(key)) verifyWritten.push({ field, key });
          }
        }
      }

      for (const { field, key } of verifyWritten) {
        const node = await this.observations.resolve(field.target).catch(() => null);
        if (!node) continue;
        try {
          field.value = await this.written.verified(key, node);
        } finally {
          await node.dispose();
        }
      }

      const { semanticTree } = !chat ? fuseAriaSnapshot(ariaTree, elements) : {};
      const viewportMarker = "\n[Page excerpt]\n";
      const viewportPrefix =
        p.text.startsWith("[Viewport scroll ") && p.text.includes(viewportMarker)
          ? p.text.slice(0, p.text.indexOf(viewportMarker) + viewportMarker.length)
          : "";
      const bodyText = article?.trim() ? article.slice(0, Math.max(0, 16000 - viewportPrefix.length)) : null;
      this.currentPage = {
        id: p.observationId,
        url: p.url,
        title: p.title,
        text: bodyText ? `${viewportPrefix}${bodyText}` : p.text,
        truncated: article?.trim() ? viewportPrefix.length + article.length > 16000 : snapshot.truncated,
        chat,
        elements,
        ...(semanticTree ? { semanticTree } : {}),
      };
      return this.currentPage;
    }
  }
  async captureScreenshot(options?: { annotate?: boolean }): Promise<{
    data: string;
    mimeType: "image/jpeg";
    url: string;
    title: string;
    annotations?: ScreenshotAnnotation[];
  }> {
    const annotate = options?.annotate === true;
    const annotations: ScreenshotAnnotation[] = [];
    const badges: {
      index: number;
      x: number;
      y: number;
      width: number;
      height: number;
      isLink: boolean;
    }[] = [];

    if (annotate && this.currentPage?.elements.length) {
      const viewport = await this.page
        .evaluate(() => ({ width: innerWidth, height: innerHeight }))
        .catch(() => ({ width: 1280, height: 720 }));
      const frameOffsets = new Map<string, { left: number; top: number } | null>();
      const mainFrame = this.page.mainFrame();

      for (const el of this.currentPage.elements) {
        if (annotations.length >= 40) break;
        const node = await this.observations.resolve(el.target).catch(() => null);
        if (!node) continue;
        try {
          const ownerFrame = await node.ownerFrame().catch(() => null);
          let offset = { left: 0, top: 0 };
          if (ownerFrame && ownerFrame !== mainFrame) {
            const key = el.target.frameId;
            if (!frameOffsets.has(key)) {
              const frameRect = await ownerFrame
                .frameElement()
                .then((frameEl) =>
                  frameEl.evaluate((f) => {
                    if (!(f instanceof Element)) return null;
                    const style = getComputedStyle(f);
                    if (
                      style.display === "none" ||
                      style.visibility === "hidden" ||
                      Number.parseFloat(style.opacity) === 0
                    )
                      return null;
                    const r = f.getBoundingClientRect();
                    return r.width > 0 && r.height > 0 ? { left: r.left, top: r.top } : null;
                  }),
                )
                .catch(() => null);
              frameOffsets.set(key, frameRect);
            }
            const cached = frameOffsets.get(key);
            if (!cached) continue;
            offset = cached;
          }
          const rect = await node
            .evaluate((target) => {
              if (!(target instanceof Element)) return null;
              const style = getComputedStyle(target);
              if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                Number.parseFloat(style.opacity) === 0
              )
                return null;
              const r = target.getBoundingClientRect();
              if (r.width < 4 || r.height < 4) return null;
              return { left: r.left, top: r.top, width: r.width, height: r.height };
            })
            .catch(() => null);
          if (!rect) continue;
          const x = rect.left + offset.left;
          const y = rect.top + offset.top;
          if (x + rect.width <= 0 || y + rect.height <= 0 || x >= viewport.width || y >= viewport.height)
            continue;
          const index = annotations.length + 1;
          annotations.push({
            index,
            elementId: el.target.elementId,
            role: el.role,
            name: el.name.slice(0, 120),
          });
          badges.push({
            index,
            x,
            y,
            width: rect.width,
            height: rect.height,
            isLink: el.role === "link",
          });
        } finally {
          await node.dispose();
        }
      }
    }

    const masks = this.page.frames().map((frame) => frame.locator("input[type=password]"));
    let hasPassword = false;
    for (const locator of masks) {
      if ((await locator.count().catch(() => 0)) > 0) {
        hasPassword = true;
        break;
      }
    }
    let data = "";
    try {
      if (badges.length > 0) {
        await this.page
          .evaluate((items) => {
            for (const existing of document.querySelectorAll('[data-pba-som="true"]')) {
              existing.remove();
            }
            const root = document.createElement("div");
            root.setAttribute("data-pba-som", "true");
            root.style.cssText =
              "position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;";
            for (const item of items) {
              const color = item.isLink ? "#155eef" : "#d92d20";
              const box = document.createElement("div");
              box.setAttribute("data-pba-som", "true");
              box.style.cssText = `position:fixed;left:${Math.max(0, Math.round(item.x))}px;top:${Math.max(0, Math.round(item.y))}px;width:${Math.max(4, Math.round(item.width))}px;height:${Math.max(4, Math.round(item.height))}px;border:1.5px solid ${color};border-radius:3px;box-sizing:border-box;pointer-events:none;`;
              const tag = document.createElement("span");
              tag.setAttribute("data-pba-som", "true");
              tag.textContent = String(item.index);
              const tagLeft = Math.min(Math.max(0, Math.round(item.x)), Math.max(0, innerWidth - 24));
              const tagTop = Math.min(Math.max(0, Math.round(item.y) - 2), Math.max(0, innerHeight - 16));
              tag.style.cssText = `position:fixed;left:${tagLeft}px;top:${tagTop}px;background:${color};color:#ffffff;font:700 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;padding:2px 4px;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,0.45);pointer-events:none;`;
              root.append(box, tag);
            }
            document.documentElement.append(root);
          }, badges)
          .catch(() => {});
      }
      try {
        const buffer = await this.page.screenshot({
          type: "jpeg",
          quality: 65,
          fullPage: false,
          animations: "disabled",
          timeout: 6000,
          ...(hasPassword ? { mask: masks, maskColor: "#000000" } : {}),
        });
        data = buffer.toString("base64");
      } catch {
        if (hasPassword) throw new RuntimeError("screenshot_unavailable");
        const cdp = await this.page.context().newCDPSession(this.page);
        try {
          const result = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 65 });
          data = result.data;
        } catch {
          throw new RuntimeError("screenshot_unavailable");
        } finally {
          await cdp.detach().catch(() => {});
        }
      }
    } finally {
      if (annotate) {
        await this.page
          .evaluate(() => {
            for (const node of document.querySelectorAll('[data-pba-som="true"]')) {
              node.remove();
            }
          })
          .catch(() => {});
      }
    }
    if (!data) throw new RuntimeError("screenshot_unavailable");
    const title = await this.page.title().catch(() => "");
    return {
      data,
      mimeType: "image/jpeg",
      url: this.page.url(),
      title: title.slice(0, 2000),
      ...(annotations.length ? { annotations } : {}),
    };
  }
  private async captureQrScreenshot(clip: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): Promise<string | null> {
    if (clip.width < 40 || clip.height < 40) return null;
    const masks = this.page.frames().map((frame) => frame.locator("input[type=password]"));
    let hasPassword = false;
    for (const locator of masks) {
      if ((await locator.count().catch(() => 0)) > 0) {
        hasPassword = true;
        break;
      }
    }
    try {
      const buffer = await this.page.screenshot({
        type: "jpeg",
        quality: 82,
        fullPage: false,
        animations: "disabled",
        clip,
        timeout: 4000,
        ...(hasPassword ? { mask: masks, maskColor: "#000000" } : {}),
      });
      const data = buffer.toString("base64");
      return data || null;
    } catch {
      return null;
    }
  }
  async inspectHandoffState(withImage = true): Promise<HandoffPageStatus> {
    const url = this.page.url();
    const title = (await this.page.title().catch(() => "")).slice(0, 300);
    const urlLogin = classifyLoginUrl(url);
    const dom = await this.page
      .evaluate(() => {
        const isVisible = (el: Element): boolean => {
          const style = getComputedStyle(el);
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            Number.parseFloat(style.opacity) === 0
          )
            return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const passwordInputs = [...document.querySelectorAll("input[type='password']")].filter(isVisible);
        const hasPasswordInput = passwordInputs.length > 0;
        const passwordRects = passwordInputs.map((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        });
        // biome-ignore lint/performance/useDomNodeTextContent: Inspect only rendered visible body text.
        const bodyText = (document.body?.innerText ?? "").slice(0, 4000);

        const humanVerifyIframe = [...document.querySelectorAll("iframe")].some((iframe) => {
          if (!isVisible(iframe)) return false;
          const meta = [
            iframe.getAttribute("src") ?? "",
            iframe.getAttribute("title") ?? "",
            iframe.getAttribute("name") ?? "",
            iframe.id,
            typeof iframe.className === "string" ? iframe.className : "",
          ].join(" ");
          return /turnstile|challenges\.cloudflare\.com|recaptcha|hcaptcha|geetest|tcaptcha|baxia|punish|nocaptcha|human[-_]?verify|安全验证|人机验证|滑块验证/i.test(
            meta,
          );
        });
        const humanVerifyWidget = [
          ...document.querySelectorAll(
            [
              ".cf-turnstile",
              "#cf-turnstile",
              "[data-cf-turnstile]",
              ".g-recaptcha",
              "#g-recaptcha",
              ".h-captcha",
              "#h-captcha",
              ".geetest_widget",
              ".geetest_panel",
              ".geetest_holder",
              ".geetest_radar_btn",
              "[class*='geetest' i]",
              "[id*='geetest' i]",
              ".nc_wrapper",
              ".nc-container",
              "#nc_1_wrapper",
              ".baxia-dialog",
              ".baxia-punish",
              ".JDJRV-suspend-slide",
              ".tcaptcha-transform",
              "[class*='turnstile' i]",
              "[id*='turnstile' i]",
              "[class*='recaptcha' i]",
              "[class*='hcaptcha' i]",
              "[class*='slide-verify' i]",
              "[class*='slider-verify' i]",
              "[class*='puzzle-verify' i]",
              "[class*='human-verify' i]",
              "[id*='human-verify' i]",
              "[class*='verify-slider' i]",
            ].join(","),
          ),
        ].some(isVisible);
        const humanVerifyText =
          /Verify you are human|Checking your browser|Cloudflare Turnstile|人机验证|安全验证|滑块验证|点选验证|行为验证|请拖动滑块|向右滑动(?:完成)?(?:验证|拼图)|拖动滑块完成拼图|按顺序点击图中|请依次点击|完成安全校验|安全校验中/i.test(
            bodyText,
          );
        const hasHumanVerify = humanVerifyIframe || humanVerifyWidget || humanVerifyText;

        const appRedirectTextPattern =
          /(?:打开|前往|去|跳转|唤起)\s*[^\n]{0,10}App(?:\s*(?:查看|打开|继续|浏览|体验|购买|领券|内查看))?|前往\s*App\s*查看|扫码下载\s*App|下载\s*[^\n]{0,10}App\s*(?:查看|继续|打开)|在\s*App\s*中(?:打开|查看)/i;
        const appRedirectModalSelectors = [
          "[role='dialog']",
          "[aria-modal='true']",
          "[class*='modal' i]",
          "[class*='dialog' i]",
          "[class*='popup' i]",
          "[class*='overlay' i]",
          "[class*='mask' i]",
          "[class*='sheet' i]",
          "[class*='drawer' i]",
          "[class*='open-app' i]",
          "[class*='openapp' i]",
          "[class*='app-redirect' i]",
          "[class*='app-modal' i]",
          "[class*='app-guide' i]",
          "[class*='download-app' i]",
          "[id*='modal' i]",
          "[id*='dialog' i]",
          "[id*='popup' i]",
          "[id*='open-app' i]",
          "[id*='app-redirect' i]",
        ].join(",");
        const hasAppRedirect = (() => {
          const candidates = new Set<Element>(document.querySelectorAll(appRedirectModalSelectors));
          for (const el of document.querySelectorAll("div, section, aside")) {
            const style = getComputedStyle(el);
            if (style.position === "fixed" || style.position === "sticky") {
              const rect = el.getBoundingClientRect();
              if (rect.width >= Math.min(200, innerWidth * 0.4) && rect.height >= 80) candidates.add(el);
            }
          }
          for (const el of candidates) {
            if (!isVisible(el)) continue;
            const rect = el.getBoundingClientRect();
            const isSemanticDialog =
              el.getAttribute("role") === "dialog" || el.getAttribute("aria-modal") === "true";
            if (!isSemanticDialog && (rect.width < 160 || rect.height < 80)) continue;
            // biome-ignore lint/performance/useDomNodeTextContent: Inspect only rendered visible modal text.
            const text = (el instanceof HTMLElement ? el.innerText : (el.textContent ?? "")).trim();
            if (!text || text.length > 600) continue;
            if (appRedirectTextPattern.test(text) && !/扫码登录|扫码安全登录/i.test(text)) return true;
          }
          const trimmedBody = bodyText.trim();
          return (
            trimmedBody.length > 0 &&
            trimmedBody.length <= 400 &&
            appRedirectTextPattern.test(trimmedBody) &&
            !/扫码登录|扫码安全登录/i.test(trimmedBody)
          );
        })();

        const qrTextCue =
          /扫码登录|手机扫码|微信扫码|打开.*App.*扫|扫描二维码|扫码安全登录|请扫码|QR\s*code/i.test(bodyText);
        const qrLoginCue =
          /扫码登录|扫码安全登录|手机扫码|微信扫码|打开.{0,10}App.{0,6}扫|扫描二维码.{0,6}登录|请扫码|QR\s*code.{0,24}(?:sign\s*in|log\s*in)|(?:sign\s*in|log\s*in).{0,24}QR\s*code/i.test(
            bodyText,
          );
        const qrDirectSelector =
          "img[src*='qr' i],img[alt*='二维码'],img[alt*='qr' i],img[class*='qr' i],img[id*='qr' i],canvas[class*='qr' i],canvas[id*='qr' i],svg[class*='qr' i],svg[id*='qr' i]";
        const qrContainerSelector =
          "[class*='qrcode' i] img,[class*='qrcode' i] canvas,[class*='qrcode' i] svg,[class*='qr-code' i] img,[class*='qr-code' i] canvas,[class*='qr-code' i] svg,[class*='qr_code' i] img,[class*='qr_code' i] canvas,[class*='qr_code' i] svg,[id*='qrcode' i] img,[id*='qrcode' i] canvas,[id*='qrcode' i] svg,[class*='qr-box' i] img,[class*='qr-box' i] canvas,[class*='qr-box' i] svg,[class*='qr' i] canvas,[class*='qr' i] img";
        const qrElementCue = [
          ...document.querySelectorAll(`${qrDirectSelector},${qrContainerSelector}`),
        ].some(isVisible);
        const hasQrCode = qrTextCue || qrElementCue;

        const loginTextCue =
          /账号登录|密码登录|短信登录|验证码登录|立即登录|欢迎登录|请先登录|Sign in to|Log in to/i.test(
            bodyText,
          );
        const hasLoginFormCue =
          loginTextCue &&
          [...document.querySelectorAll("form")].some((form) => {
            if (!isVisible(form)) return false;
            // biome-ignore lint/performance/useDomNodeTextContent: Inspect only rendered visible form text.
            const formText = form.innerText.slice(0, 1000);
            const hasCredentialInput = [
              ...form.querySelectorAll(
                "input[type='tel'],input[type='email'],input[type='text'],input[autocomplete='one-time-code'],input[autocomplete='username'],input[placeholder*='手机'],input[placeholder*='验证码'],input[placeholder*='账号']",
              ),
            ].some(isVisible);
            return hasCredentialInput && /登录|验证码|手机号|账号|Sign in|Log in|OTP/i.test(formText);
          });

        const errorNodes = [
          ...document.querySelectorAll(
            "[role='alert'],.error,.err-msg,.msg-error,.login-error,.tips-error,.error-tip,.ant-message-error,.el-message--error",
          ),
        ].filter(isVisible);
        let loginError: string | null = null;
        for (const node of errorNodes) {
          // biome-ignore lint/performance/useDomNodeTextContent: Read only visible error text.
          const text = (node instanceof HTMLElement ? node.innerText : (node.textContent ?? ""))
            .replace(/\s+/g, " ")
            .trim();
          if (
            text &&
            text.length <= 160 &&
            /错误|失败|失效|过期|超时|不正确|无效|重试|验证|error|invalid|expired|incorrect|failed/i.test(
              text,
            )
          ) {
            loginError = text;
            break;
          }
        }

        const overlapsPassword = (box: {
          left: number;
          top: number;
          right: number;
          bottom: number;
        }): boolean =>
          passwordRects.some(
            (p) => box.left < p.right && box.right > p.left && box.top < p.bottom && box.bottom > p.top,
          );

        let qrClip: { x: number; y: number; width: number; height: number } | null = null;
        if (hasQrCode) {
          const candidateSet = new Set<Element>(
            document.querySelectorAll(`${qrDirectSelector},${qrContainerSelector}`),
          );
          if (qrTextCue) {
            for (const el of document.querySelectorAll("canvas,img,svg")) candidateSet.add(el);
          }
          let bestScore = 0;
          let bestClip: { x: number; y: number; width: number; height: number } | null = null;
          for (const el of candidateSet) {
            if (!isVisible(el)) continue;
            if (el.querySelector("input[type='password']")) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width < 80 || rect.width > 420 || rect.height < 80 || rect.height > 420) continue;
            const ratio = Math.max(rect.width, rect.height) / Math.min(rect.width, rect.height);
            if (ratio > 1.25) continue;
            const visLeft = Math.max(0, rect.left);
            const visTop = Math.max(0, rect.top);
            const visRight = Math.min(innerWidth, rect.right);
            const visBottom = Math.min(innerHeight, rect.bottom);
            if (visRight - visLeft < 64 || visBottom - visTop < 64) continue;
            if (overlapsPassword({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }))
              continue;

            const selfMeta = [
              el.getAttribute("src") ?? "",
              el.getAttribute("alt") ?? "",
              el.id,
              typeof el.className === "string" ? el.className : (el.getAttribute("class") ?? ""),
            ].join(" ");
            const container = el.closest(
              "[class*='qr' i],[id*='qr' i],[class*='scan' i],[data-testid*='qr' i]",
            );
            const containerMeta = container
              ? `${container.id} ${typeof container.className === "string" ? container.className : ""}`
              : "";

            let score = 0;
            if (/qr|二维码/i.test(selfMeta)) score += 4;
            if (/qrcode|qr[-_]?code|qr[-_]?box|login[-_]?qr|scan[-_]?qr/i.test(containerMeta)) score += 3;
            else if (container) score += 2;
            if (el.tagName === "CANVAS") score += 2;
            if (el instanceof HTMLImageElement && el.complete && el.naturalWidth >= 80) score += 1;
            if (ratio <= 1.08) score += 2;
            if (rect.width >= 120 && rect.width <= 300 && rect.height >= 120 && rect.height <= 300)
              score += 1;
            if (/logo|avatar|icon|banner|background/i.test(selfMeta)) score -= 4;
            if (score <= 0) continue;

            let chosen: { x: number; y: number; width: number; height: number } | null = null;
            for (const pad of [20, 12, 4, 0]) {
              const x = Math.max(0, Math.floor(rect.left - pad));
              const y = Math.max(0, Math.floor(rect.top - pad));
              const right = Math.min(innerWidth, Math.ceil(rect.right + pad));
              const bottom = Math.min(innerHeight, Math.ceil(rect.bottom + pad));
              const width = right - x;
              const height = bottom - y;
              if (width >= 80 && height >= 80 && !overlapsPassword({ left: x, top: y, right, bottom })) {
                chosen = { x, y, width, height };
                break;
              }
            }
            if (!chosen) continue;
            if (score > bestScore) {
              bestScore = score;
              bestClip = chosen;
            }
          }
          qrClip = bestClip;
        }

        return {
          hasPasswordInput,
          hasQrCode,
          qrLoginCue,
          loginTextCue,
          hasLoginFormCue,
          hasHumanVerify,
          hasAppRedirect,
          loginError,
          qrClip,
        };
      })
      .catch(() => ({
        hasPasswordInput: false,
        hasQrCode: false,
        qrLoginCue: false,
        loginTextCue: false,
        hasLoginFormCue: false,
        hasHumanVerify: false,
        hasAppRedirect: false,
        loginError: null,
        qrClip: null,
      }));

    let hasHumanVerifyFrame = false;
    for (const frame of this.page.frames()) {
      if (frame === this.page.mainFrame() || frame.isDetached()) continue;
      const frameUrl = frame.url();
      if (
        /challenges\.cloudflare\.com|turnstile|recaptcha|hcaptcha|geetest|tcaptcha|baxia|punish|nocaptcha|human[-_]?verify/i.test(
          frameUrl,
        )
      ) {
        const visible = await frame
          .frameElement()
          .then((el) =>
            el.evaluate((node) => {
              if (!(node instanceof Element)) return false;
              const style = getComputedStyle(node);
              if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                Number.parseFloat(style.opacity) === 0
              )
                return false;
              const rect = node.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            }),
          )
          .catch(() => false);
        if (visible) {
          hasHumanVerifyFrame = true;
          break;
        }
      }
    }

    const hasHumanVerify = Boolean(
      dom.hasHumanVerify ||
        hasHumanVerifyFrame ||
        classifyHumanVerifyUrl(url) ||
        /Just a moment|Attention Required|Verify you are human|人机验证|安全验证|滑块验证/i.test(title),
    );
    const isLoginQr = Boolean(
      dom.hasQrCode &&
        (urlLogin || dom.loginTextCue || dom.qrLoginCue || dom.hasPasswordInput || Boolean(dom.loginError)),
    );
    const isLoginForm = Boolean(
      dom.hasPasswordInput || urlLogin || Boolean(dom.loginError) || dom.hasLoginFormCue,
    );
    const hasAppRedirect = dom.hasAppRedirect;

    let gateKind: HandoffGateKind = "none";
    if (hasHumanVerify) gateKind = "human_verify";
    else if (isLoginQr) gateKind = "login_qr";
    else if (isLoginForm) gateKind = "login_form";
    else if (hasAppRedirect) gateKind = "app_redirect";

    const requiresLogin = gateKind !== "none";
    let screenshot: string | null = null;
    let qrScreenshot: string | null = null;
    if (withImage) {
      const shot = await this.captureScreenshot().catch(() => null);
      screenshot = shot?.data ?? null;
      if (dom.hasQrCode && dom.qrClip) {
        qrScreenshot = await this.captureQrScreenshot(dom.qrClip);
      }
    }
    return {
      url,
      title,
      requiresLogin,
      hasQrCode: dom.hasQrCode,
      hasPasswordInput: dom.hasPasswordInput,
      loginError: dom.loginError,
      gateKind,
      screenshot,
      qrScreenshot,
      mimeType: "image/jpeg",
    };
  }
  async inspect(action: BrowserAction, profileId: string) {
    const facts = {
      action: action.type,
      label: action.type,
      secret: false,
      file: false,
      search: false,
      link: false,
      submit: false,
      formText: "",
    };
    let identity: unknown =
      action.type === "navigate" || action.type === "open_tab"
        ? { type: action.type, url: action.url }
        : action.type === "switch_tab" || action.type === "close_tab"
          ? { type: action.type, tabId: action.tabId }
          : action.type === "read_page"
            ? { type: action.type, url: action.url, offset: action.offset, hash: action.hash }
            : null;
    if (action.type === "form_plan")
      identity = { type: action.type, fields: action.fields.map(({ field, value }) => ({ field, value })) };
    let preview =
      action.type === "navigate" || action.type === "open_tab"
        ? action.url
        : action.type === "switch_tab" || action.type === "close_tab"
          ? action.tabId
          : "";
    if (action.type === "chat_send") {
      const chat = await this.chat.inspect(action.text);
      identity = { thread: chat.thread, draft: chat.draft, turnId: action.turnId };
      preview = action.text;
    }
    if ("target" in action) {
      const element = await this.trace("target.resolve", () =>
        this.observations.resolve(action.target),
      ).catch((error) => {
        if (error instanceof ObservationError)
          throw new RuntimeError(`${error.message}${error.phase ? `:${error.phase}` : ""}`);
        throw error;
      });
      try {
        const semantics = await element.evaluate(interactionFacts);
        const localName = await element.evaluate(recruitFieldName);
        if (localName && !semantics.secret && !semantics.highImpact) {
          semantics.label = localName;
          if (action.type === "fill") semantics.ordinaryFill = true;
        }
        const recruit = await element.evaluate(recruitControl);
        const control = recruit?.control ?? (await element.evaluate(controlDescriptor));
        if (recruit && !semantics.secret && !semantics.highImpact) {
          semantics.ordinaryControl = true;
          semantics.label = recruit.control.label ?? semantics.label;
        }
        if (
          ["fill", "select_option", "set_checked"].includes(action.type) &&
          control &&
          !control.actions.includes(action.type)
        )
          throw new RuntimeError(
            `unsupported_control_action:${control.kind}:use_${control.actions.join("_or_") || "manual_file_selection"}`,
          );
        if (["select_option", "set_checked"].includes(action.type) && !control)
          throw new RuntimeError("unsupported_control_action");
        if (action.type === "upload_file") {
          const taskFile = this.task?.attachments?.find((f) => f.id === action.fileId);
          if (taskFile) {
            if (
              !this.task?.application ||
              control?.kind !== "file" ||
              ![control.key, control.label, semantics.label].includes(taskFile.field)
            )
              throw new RuntimeError("attachment_target_not_authorized");
            await applicationForm(this.page, this.task.application, element);
            preview = `${taskFile.name} (${taskFile.sha256})`;
          } else {
            const conversationFile = this.upload?.file.id === action.fileId ? this.upload.file : undefined;
            if (!conversationFile) throw new RuntimeError("attachment_target_not_authorized");
            const hasFileInput = control?.kind === "file" || (await element.evaluate(hasFileInputTarget));
            const canTriggerChooser =
              !hasFileInput && (await element.evaluate(isUploadTriggerElement, semantics.label));
            if (!hasFileInput && !canTriggerChooser)
              throw new RuntimeError("attachment_target_not_authorized");
            preview = `${conversationFile.name} (${conversationFile.sha256})`;
          }
        }
        if (action.type === "submit_application") {
          if (!this.task?.application || semantics.label !== this.task.application.submitLabel)
            throw new RuntimeError("application_target_mismatch");
          await applicationForm(this.page, this.task.application, element);
        }
        const localToggle = await element.evaluate(greenhouseToggle);
        const destination =
          action.type === "click"
            ? await element.evaluate((node) => {
                if (!(node instanceof HTMLAnchorElement)) return null;
                // A no-op href is a UI event target, not a destination. Its
                // handler still goes through normal permission/binding checks.
                if (/^javascript:\s*(?:void\s*\(\s*0\s*\)\s*;?|;?)$/i.test(node.href.trim())) return null;
                return node.href;
              })
            : null;
        if (destination && !(await this.allowsNavigation(destination)))
          throw new RuntimeError(`navigation_not_authorized:${new URL(destination).origin}`);
        const submission = await element.evaluate(submissionTarget);
        const data = await element.evaluate(
          (node, { sendSelector, redact }) => {
            const surface = node;
            if (
              node instanceof HTMLLabelElement &&
              node.control instanceof HTMLInputElement &&
              ["submit", "image"].includes(node.control.type)
            )
              node = node.control;
            const form =
              node instanceof HTMLInputElement ||
              node instanceof HTMLButtonElement ||
              node instanceof HTMLTextAreaElement
                ? node.form
                : node.closest("form");
            const fields = Array.from(form?.elements ?? []).map((el) => ({
              name: el.getAttribute("name") || el.getAttribute("aria-label") || "",
              type: el.getAttribute("type") || "text",
              disabled: el.matches(":disabled"),
              files:
                el instanceof HTMLInputElement && el.type === "file"
                  ? Array.from(el.files ?? []).map((f) => ({
                      name: f.name,
                      size: f.size,
                      type: f.type,
                      modified: f.lastModified,
                    }))
                  : null,
              checked:
                el instanceof HTMLInputElement && ["checkbox", "radio"].includes(el.type) ? el.checked : null,
              selected:
                el instanceof HTMLSelectElement
                  ? Array.from(el.selectedOptions).map((option) => (redact ? "[redacted]" : option.value))
                  : null,
              value: redact
                ? "[redacted]"
                : el instanceof HTMLInputElement ||
                    el instanceof HTMLTextAreaElement ||
                    el instanceof HTMLSelectElement
                  ? el.value
                  : "",
            }));
            return {
              chatSend: node.matches(sendSelector),
              formText: redact
                ? "[敏感内容已隐藏]"
                : fields
                    .map(
                      (f) =>
                        `${f.name}: ${f.selected ? f.selected.join(", ") : f.value}${f.checked === null ? "" : f.checked ? " [已勾选]" : " [未勾选]"}${f.disabled ? " [禁用，不提交]" : ""}`,
                    )
                    .join("\n"),
              identity: {
                surface:
                  surface === node
                    ? null
                    : {
                        tag: surface.tagName,
                        for: surface.getAttribute("for"),
                        controlId: node.id,
                        handlers: ["onclick", "oninput", "onchange"].map((key) => [
                          key,
                          surface.getAttribute(key),
                        ]),
                      },
                tag: node.tagName,
                type: node.getAttribute("type"),
                href: node instanceof HTMLAnchorElement ? node.href : node.getAttribute("href"),
                // Handler text remains only in this in-memory identity, never in
                // policy facts or preview. Only its enclosing digest is stored.
                attributes: [
                  "form",
                  "formaction",
                  "formmethod",
                  "formtarget",
                  "formenctype",
                  "formnovalidate",
                  "target",
                  "download",
                  "data-method",
                  "data-turbo-method",
                  "onclick",
                  "oninput",
                  "onchange",
                ].map((key) => [key, node.getAttribute(key)]),
                formHandlers: ["onsubmit", "oninput", "onchange"].map((key) => [
                  key,
                  form?.getAttribute(key),
                ]),
                disabled: node.matches(":disabled"),
                action: form?.action,
                method: form?.method,
                fields,
              },
            };
          },
          { sendSelector: chatgptSendSelector, redact: semantics.secret || semantics.sensitiveForm },
        );
        if (action.type === "click" && data.chatSend && this.chat.supported())
          throw new RuntimeError("use_verified_chat_send");
        Object.assign(facts, { formText: data.formText }, semantics, {
          localToggle: localToggle || semantics.ordinaryDropdown,
        });
        identity = {
          target: {
            documentId: action.target.documentId,
            frameId: action.target.frameId,
            elementId: action.target.elementId,
          },
          label: semantics.label,
          semantics,
          submission,
          application: action.type === "submit_application" ? this.task?.application : undefined,
          attachment:
            action.type === "upload_file"
              ? (this.task?.attachments?.find((f) => f.id === action.fileId) ??
                (this.upload?.file.id === action.fileId ? this.upload.file : undefined))
              : undefined,
          request: semantics.secret
            ? "[redacted]"
            : action.type === "fill" || action.type === "select_option"
              ? action.text
              : action.type === "set_checked"
                ? action.checked
                : action.type,
          identity: data.identity,
        };
        const uploadAttachment =
          action.type === "upload_file"
            ? (this.task?.attachments?.find((f) => f.id === action.fileId) ??
              (this.upload?.file.id === action.fileId ? this.upload.file : undefined))
            : undefined;
        preview = semantics.secret
          ? "敏感内容由用户在官方网页处理"
          : action.type === "fill"
            ? action.text
            : action.type === "upload_file"
              ? `${uploadAttachment?.name ?? action.fileId} (authorized attachment)`
              : action.type === "submit_application"
                ? `Job ${this.task?.application?.jobId}: ${data.formText}`
                : data.formText;
      } finally {
        await element.dispose();
      }
    }
    // Only hashes cross the gateway. Cookies and storage values stay in memory.
    // Read-only navigation/observation actions (L0) never require approval or mutate
    // remote state; hashing volatile third-party analytics cookies/localStorage from
    // the current page would falsely invalidate `navigate`/`read_page` on active sites.
    const includePageSessionState = ![
      "navigate",
      "open_tab",
      "switch_tab",
      "close_tab",
      "read_page",
      "scroll",
      "wait",
      "extract",
    ].includes(action.type);
    const cookies = includePageSessionState
      ? await this.page.context().cookies(this.page.url().startsWith("http") ? this.page.url() : undefined)
      : [];
    const storage = includePageSessionState
      ? await this.page.evaluate(() => {
          try {
            return JSON.stringify(localStorage);
          } catch {
            return "";
          }
        })
      : "";
    const receiptBaseline =
      action.type === "submit_application"
        ? JSON.stringify(await applicationBaseline(this.page, this.task))
        : undefined;
    const bindingUrl =
      action.type === "navigate" || action.type === "open_tab" ? action.url : this.page.url();
    const binding: ActionBinding = {
      ...(receiptBaseline === undefined ? {} : { receiptBaseline }),
      ...("target" in action ? { targetKey: await this.observations.identity(action.target) } : {}),
      url: bindingUrl,
      profileId,
      documentId: "target" in action ? action.target.documentId : action.type,
      fingerprint: createHash("sha256")
        .update(JSON.stringify({ identity, receiptBaseline, url: bindingUrl, profileId, cookies, storage }))
        .digest("hex"),
      label: facts.label,
      preview,
    };
    return {
      binding,
      facts: {
        ...facts,
        authorizedFile: action.type === "upload_file",
        chat: action.type === "chat_send" && this.chat.supported(),
      },
    };
  }
  async attachmentState() {
    return acceptedAttachments(this.page, this.task);
  }
  async receipt() {
    return applicationReceipt(this.page, this.task);
  }
  async verify() {
    return verifyForm(
      this.formPlan,
      this.currentPage ?? { id: "", url: this.page.url(), title: "", text: "", elements: [] },
      (target) => this.observations.resolve(target),
    );
  }
  async perform(
    action: BrowserAction,
    dispatch: () => Promise<void>,
    assertActive: () => Promise<unknown> = async () => {},
  ): Promise<string> {
    // A single ledger dispatch covers at most two safe GET/read attempts.
    let dispatched = false;
    const once = async () => {
      if (!dispatched) {
        await dispatch();
        dispatched = true;
      }
    };
    for (let attempt = 0; ; attempt++) {
      await assertActive();
      try {
        return await this.performOnce(action, once);
      } catch (error) {
        if (
          !dispatched ||
          attempt >= 1 ||
          !["navigate", "read_page"].includes(action.type) ||
          (error instanceof RuntimeError && /article_changed|hash_required|offset_out/.test(error.message))
        )
          throw error;
        if (error instanceof SearchVerificationError && error.diagnostic.challenge) throw error;
        await delay(500);
      }
    }
  }
  private async performOnce(action: BrowserAction, dispatch: () => Promise<void>): Promise<string> {
    if (action.type === "fill_section") throw new RuntimeError("section_requires_gateway");
    if (action.type === "open_tab" || action.type === "switch_tab" || action.type === "close_tab")
      throw new RuntimeError("tab_action_requires_gateway");
    if (action.type === "verify_application") {
      await dispatch();
      const receipt = await this.receipt();
      return JSON.stringify({ kind: "application_verification", complete: !!receipt, ...receipt });
    }
    if (action.type === "form_plan") {
      await dispatch();
      return "form_plan_saved";
    }
    if (action.type === "verify_form") {
      await dispatch();
      if (!this.currentPage) return JSON.stringify({ kind: "form_verification", complete: false, count: 0 });
      return verifyForm(this.formPlan, this.currentPage, (target) => this.observations.resolve(target));
    }
    if (action.type === "navigate") {
      const search = searchNavigation(new URL(action.url));
      const before = search
        ? await this.page.evaluate(searchEvidence, { ...search, baseline: true }).catch(() => null)
        : null;
      await dispatch();
      const response = await this.trace("input.navigate", () =>
        this.page.goto(action.url, { waitUntil: search ? "commit" : "domcontentloaded", timeout: 10000 }),
      );
      if (search) {
        const evidence = await this.trace("search.navigate.verify", () =>
          waitForSearchResults(
            this.page,
            search,
            before,
            8000,
            response ? { responseStatus: response.status(), renderTimeoutMs: 20000 } : undefined,
          ),
        );
        return verifiedSearchResult(evidence);
      }
      return this.page.url();
    }
    if (action.type === "read_page") {
      await dispatch();
      if (action.url) {
        const response = await this.page.goto(action.url, { waitUntil: "domcontentloaded", timeout: 10000 });
        if (response && !response.ok()) throw new RuntimeError(`article_http_error_${response.status()}`);
      }
      return readArticle(this.page, action.offset, action.hash);
    }
    if (action.type === "wait") {
      await dispatch();
      await delay(this.chat.chatgpt.supported() ? 2000 : 800);
      return "wait_completed; inspect current evidence";
    }
    if (action.type === "scroll") {
      await dispatch();
      return scrollPage(this.page, action.direction, 800);
    }
    if (action.type === "chat_send")
      return this.trace("chat.send.verify", () => this.chat.send(action.text, dispatch));
    const element = await this.trace("target.resolve", () => this.observations.resolve(action.target)).catch(
      (error) => {
        if (error instanceof ObservationError)
          throw new RuntimeError(`${error.message}${error.phase ? `:${error.phase}` : ""}`);
        throw error;
      },
    );
    try {
      if (action.type === "extract") {
        await dispatch();
        return await element.evaluate((node) => {
          if (node instanceof HTMLInputElement && node.type === "file")
            return JSON.stringify({
              kind: "file_control",
              selectedCount: node.files?.length ?? 0,
              accept: node.accept || null,
              multiple: node.multiple,
              note: "DOM metadata only; no file contents read or uploaded. Empty selection is a confirmed state, not a failed read.",
            });
          return node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
            ? node.value
            : (node.textContent ?? "");
        });
      }
      if (action.type === "upload_file") {
        const upload = this.upload;
        if (!upload || upload.file.id !== action.fileId) throw new RuntimeError("attachment_payload_missing");
        const isTaskAttachment = Boolean(this.task?.attachments?.some((f) => f.id === action.fileId));
        if (
          isTaskAttachment &&
          (await this.attachmentState()).find((f) => f.id === action.fileId)?.accepted
        ) {
          await dispatch();
          return JSON.stringify({
            kind: "attachment_verification",
            id: action.fileId,
            fileName: upload.file.name,
            accepted: true,
            skipped: true,
          });
        }
        if (!isTaskAttachment) {
          const fileInputHandle = await element.evaluateHandle(resolveFileInput);
          const fileInput = fileInputHandle.asElement();
          try {
            if (fileInput) {
              await dispatch();
              await fileInput.setInputFiles(
                { name: upload.file.name, mimeType: upload.file.mimeType, buffer: upload.buffer },
                { timeout: 5000 },
              );
              const selected = await fileInput.evaluate((input, expectedName) => {
                if (!(input instanceof HTMLInputElement) || input.type !== "file" || !input.files?.length)
                  return false;
                return Array.from(input.files).some((file) => file.name === expectedName);
              }, upload.file.name);
              if (!selected) throw new RuntimeError("attachment_acceptance_unknown");
              return JSON.stringify({
                kind: "attachment_verification",
                id: action.fileId,
                fileName: upload.file.name,
                accepted: true,
              });
            }
          } finally {
            await fileInputHandle.dispose();
          }
          await element.scrollIntoViewIfNeeded({ timeout: 2000 });
          await element.click({ trial: true, timeout: 3000 });
          await this.observations.validate(action.target);
          await dispatch();
          const [chooser] = await Promise.all([
            this.page.waitForEvent("filechooser", { timeout: 4000 }),
            element.click({ timeout: 3000 }),
          ]);
          await chooser.setFiles({
            name: upload.file.name,
            mimeType: upload.file.mimeType,
            buffer: upload.buffer,
          });
          return JSON.stringify({
            kind: "attachment_verification",
            id: action.fileId,
            fileName: upload.file.name,
            accepted: true,
            via: "filechooser",
          });
        }
        await dispatch();
        await element.setInputFiles(
          { name: upload.file.name, mimeType: upload.file.mimeType, buffer: upload.buffer },
          { timeout: 5000 },
        );
        const deadline = performance.now() + 5000;
        do {
          if ((await this.attachmentState()).find((f) => f.id === action.fileId)?.accepted)
            return JSON.stringify({
              kind: "attachment_verification",
              id: action.fileId,
              fileName: upload.file.name,
              accepted: true,
            });
          await delay(100);
        } while (performance.now() < deadline);
        throw new RuntimeError("attachment_acceptance_unknown");
      }
      if (action.type === "submit_application") {
        if (await this.receipt()) throw new RuntimeError("application_receipt_already_present");
        const baseline = await applicationBaseline(this.page, this.task);
        await element.scrollIntoViewIfNeeded({ timeout: 2000 });
        await element.click({ trial: true, timeout: 3000 });
        await this.observations.validate(action.target);
        await dispatch();
        await element.click({ timeout: 3000 });
        const deadline = performance.now() + 5000;
        do {
          const receipt = await this.receipt();
          if (receipt && !baseline.includes(receipt.reference))
            return JSON.stringify({ kind: "application_verification", complete: true, ...receipt });
          await delay(100);
        } while (performance.now() < deadline);
        throw new RuntimeError("application_receipt_missing");
      }
      if (action.type === "click") {
        await element.scrollIntoViewIfNeeded({ timeout: 2000 });
        await this.trace("target.validate", () => this.observations.validate(action.target));
        const submission = await element.evaluate(submissionTarget);
        const facts = await element.evaluate(interactionFacts);
        const search =
          facts.search && submission?.method === "GET" && !submission.target
            ? await element.evaluate(searchExpectation)
            : null;
        if (search) {
          // Trial performs actionability checks only, before the dispatch gate.
          // Never infer non-delivery from a timeout after the real click begins.
          await this.trace("input.trial", () => element.click({ trial: true, timeout: 3000 })).catch(
            async (error: unknown) => {
              // Only fixed classifications and geometry leave the browser; never
              // persist Playwright's raw error (it can contain page text/values).
              const message = error instanceof Error ? error.message : "";
              const diagnostics = await element
                .evaluate((node) => {
                  const rect = node.getBoundingClientRect();
                  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                  return {
                    connected: node.isConnected,
                    width: rect.width,
                    height: rect.height,
                    viewportWidth: innerWidth,
                    viewportHeight: innerHeight,
                    centerInViewport:
                      rect.x + rect.width / 2 >= 0 &&
                      rect.x + rect.width / 2 < innerWidth &&
                      rect.y + rect.height / 2 >= 0 &&
                      rect.y + rect.height / 2 < innerHeight,
                    centerHitsTarget: Boolean(hit && (hit === node || node.contains(hit))),
                  };
                })
                .catch(() => null);
              throw new RuntimeError(
                `search_target_not_actionable:${JSON.stringify({
                  intercepted: message.includes("intercepts pointer events"),
                  outsideViewport: message.includes("outside of the viewport"),
                  unstable: message.includes("not stable"),
                  invisible: message.includes("not visible"),
                  detached: message.includes("detached"),
                  diagnostics,
                  next: "No click was dispatched. Do not repeat this blocked target. Observe afresh; if a clearly identified non-sensitive promotion close control is visible, choose it as a separate action, then observe again before searching. Otherwise stop and explain the obstruction. Never force click or dismiss login/security prompts.",
                })}`,
              );
            },
          );
          await this.trace("target.validate", () => this.observations.validate(action.target));
        }
        const before = search
          ? await this.page.evaluate(searchEvidence, { ...search, baseline: true })
          : null;
        if (search)
          return await this.trace("search.submit.verify", () =>
            submitSearch(this.page, element, search, before, dispatch),
          );
        await dispatch();
        // Capture a submission receipt; a lost response after dispatch is unknown.
        let receiptTimer: ReturnType<typeof setTimeout> | undefined;
        const response = submission
          ? this.page
              .waitForResponse(
                (r) =>
                  r.url().split("?")[0] === submission.url.split("?")[0] &&
                  r.request().method() === submission.method,
                { timeout: 4000 },
              )
              .then(async (r) => {
                const finished = await Promise.race([
                  r.finished(),
                  new Promise<never>((_, reject) => {
                    receiptTimer = setTimeout(() => reject(new Error("submission_receipt_missing")), 3000);
                  }),
                ]).finally(() => clearTimeout(receiptTimer));
                if (!r.ok() || finished) throw new RuntimeError("submission_receipt_missing");
              })
              .catch(() => {
                throw new RuntimeError("submission_receipt_missing");
              })
          : Promise.resolve();
        const click = this.trace("input.click", () => element.click({ timeout: 3000 }));
        const results = await Promise.allSettled([response, click]);
        const failure = results.find((r) => r.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
        return "click_delivered";
      }
      const recruit = await element.evaluate(recruitControl);
      const descriptor = recruit?.control ?? (await element.evaluate(controlDescriptor));
      if (!descriptor?.actions.includes(action.type)) throw new RuntimeError("unsupported_control_action");
      await element.scrollIntoViewIfNeeded({ timeout: 2000 });
      await this.observations.validate(action.target);
      const before = await readControlState(element);
      const expected = action.type === "set_checked" ? action.checked : action.text;
      if (before.committed && before.valid && fieldValueMatches(descriptor.kind, before.value, expected)) {
        await dispatch();
        await this.written.remember(fieldKey(action.target.frameId, descriptor), element, before.value);
        return String(before.value);
      }
      if (action.type === "select_option") {
        if (recruit) {
          // Composite selects receive input through their wrapper; their inner
          // readonly textbox can be covered by the widget's search/tag layer.
          const triggerHandle = await element.evaluateHandle((node) =>
            node.matches("input.el-input__inner") ? node.closest(".el-select") : node,
          );
          const trigger = triggerHandle.asElement();
          try {
            if (!trigger) throw new RuntimeError("select_trigger_missing");
            const open = await element.evaluate(
              (node, container) =>
                Array.from(node.closest(container)?.querySelectorAll("ul") ?? []).some((n) =>
                  n.checkVisibility(),
                ),
              recruit.container,
            );
            if (!open) {
              await trigger.evaluate((node) =>
                node.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }),
              );
              const position = await trigger.evaluate(visibleClickPosition);
              await trigger.click({ trial: true, timeout: 3000, ...(position ? { position } : {}) });
              await this.observations.validate(action.target);
              await dispatch();
              await trigger.click({ timeout: 3000, ...(position ? { position } : {}) });
            } else await dispatch();
            if (
              [".country-select", ".telephone-select"].includes(recruit.container) &&
              !recruit.control.options.includes(action.text)
            ) {
              // Clear only the filter, then click a real option. Never enter the
              // expected value as a query that could masquerade as a selection.
              await element.fill("", { timeout: 3000 });
              await delay(150);
            }
          } finally {
            await triggerHandle.dispose();
          }
          // Opening/filtering can replace the option nodes, so resolve afterwards.
          const optionHandle = await element.evaluateHandle(
            (node, { container, text }) => {
              const root = node.closest(container);
              const portal =
                container === ".expect-Work-Cities-select"
                  ? Array.from(document.querySelectorAll(".country-select-popper")).filter((n) =>
                      n.checkVisibility(),
                    )
                  : [];
              const options = Array.from(
                (portal.length === 1 ? portal[0] : root)?.querySelectorAll("ul > li") ?? [],
              ).filter(
                (option) =>
                  option.checkVisibility() &&
                  option.textContent?.trim() === text &&
                  !option.matches(".disabled,.is-disabled,[aria-disabled=true]"),
              );
              return options.length === 1 ? options[0] : null;
            },
            { container: recruit.container, text: action.text },
          );
          const option = optionHandle.asElement();
          try {
            if (!option)
              return "field_unverified: select option missing after opening; selection was not clicked";
            // Long scrollable menus may still be animating after filtering.
            // Establish actionability before the single selection click.
            let position: { x: number; y: number } | undefined;
            try {
              await option.scrollIntoViewIfNeeded({ timeout: 3000 });
              position = await option.evaluate(visibleClickPosition);
              await option.click({ trial: true, timeout: 3000, ...(position ? { position } : {}) });
            } catch {
              return "field_unverified: option click was NOT dispatched because the visible option is obstructed or unstable; inspect afresh, preserve the draft";
            }
            await option.click({ timeout: 5000, ...(position ? { position } : {}) });
          } catch (error) {
            throw new RuntimeError(
              error instanceof Error && error.message.includes("detached")
                ? "select_option_detached_after_open"
                : "select_option_actionability_or_receipt_failed",
            );
          } finally {
            await optionHandle.dispose();
          }
        } else if (descriptor.kind === "select") {
          if (!descriptor.options.includes(action.text)) throw new RuntimeError("select_option_not_found");
          await dispatch();
          await element.selectOption({ label: action.text }, { timeout: 3000 });
        } else {
          const findOption = (targetNode: typeof element, optionText: string) =>
            targetNode.evaluateHandle((node, text) => {
              const findIn = (root: Element | null): Element | null => {
                if (!root?.checkVisibility()) return null;
                const matches = Array.from(
                  root.querySelectorAll('[role="option"],li,[class*="option" i]'),
                ).filter((o) => {
                  if (
                    !o.checkVisibility() ||
                    o.getAttribute("aria-disabled") === "true" ||
                    o.matches('.disabled,.is-disabled,[class*="disabled" i]')
                  )
                    return false;
                  if (o.querySelector('[role="option"],li')) return false;
                  // biome-ignore lint/performance/useDomNodeTextContent: Match visible option label.
                  const label = (o instanceof HTMLElement ? o.innerText : (o.textContent ?? ""))
                    .replace(/\s+/g, " ")
                    .trim();
                  return label === text;
                });
                return matches.length === 1 ? (matches[0] ?? null) : null;
              };
              const controlled = document.getElementById(
                node.getAttribute("aria-controls") ?? node.getAttribute("aria-owns") ?? "",
              );
              const direct = findIn(controlled);
              if (direct) return direct;
              const popups = Array.from(
                document.querySelectorAll(
                  '[role="listbox"],.ant-select-dropdown,.arco-select-popup,.el-select-dropdown,.ud__select-dropdown,[class*="select-dropdown" i],[class*="select-popup" i],[class*="select-popover" i],[class*="dropdown-menu" i]',
                ),
              ).filter((el) => el.checkVisibility());
              for (const popup of popups) {
                const match = findIn(popup);
                if (match) return match;
              }
              return null;
            }, optionText);

          const isCustomNonInput = await element.evaluate(
            (node) =>
              node.getAttribute("role") === "combobox" &&
              !(
                node instanceof HTMLInputElement ||
                node instanceof HTMLSelectElement ||
                node instanceof HTMLTextAreaElement
              ),
          );
          let handle = await findOption(element, action.text);
          let option = handle.asElement();
          let opened = false;
          try {
            if (!option && isCustomNonInput) {
              await element.scrollIntoViewIfNeeded({ timeout: 2000 });
              await element.click({ trial: true, timeout: 3000 });
              await this.observations.validate(action.target);
              await dispatch();
              opened = true;
              await element.click({ timeout: 3000 });
              const openDeadline = performance.now() + 600;
              while (!option && performance.now() < openDeadline) {
                await delay(100);
                await handle.dispose();
                handle = await findOption(element, action.text);
                option = handle.asElement();
              }
              if (!option) {
                const innerInputHandle = await element.evaluateHandle(
                  (node) =>
                    Array.from(node.querySelectorAll<HTMLInputElement>("input")).find(
                      (input) =>
                        !input.disabled &&
                        !input.readOnly &&
                        ["text", "search", ""].includes(input.type) &&
                        input.checkVisibility(),
                    ) ?? null,
                );
                const innerInput = innerInputHandle.asElement();
                try {
                  if (innerInput) {
                    await innerInput.fill(action.text, { timeout: 3000 });
                    const filterDeadline = performance.now() + 800;
                    while (!option && performance.now() < filterDeadline) {
                      await delay(100);
                      await handle.dispose();
                      handle = await findOption(element, action.text);
                      option = handle.asElement();
                    }
                  }
                } finally {
                  await innerInputHandle.dispose();
                }
              }
            }
            if (!option) {
              if (opened)
                return "field_unverified: select option missing after opening; inspect available options before selecting";
              throw new RuntimeError(
                "combobox_options_missing:fill_search_text_then_inspect_and_select_exact_visible_option",
              );
            }
            await option.scrollIntoViewIfNeeded({ timeout: 2000 });
            if (!opened) {
              await option.click({ trial: true, timeout: 2000 });
              await this.observations.validate(action.target);
              await dispatch();
            }
            await option.click({ timeout: 3000 });
          } finally {
            await handle.dispose();
          }
        }
      } else if (action.type === "set_checked") {
        if (descriptor.kind === "radio" && !action.checked)
          throw new RuntimeError("radio_requires_selecting_another_choice");
        const nativeHandle = await element.evaluateHandle((node) =>
          node instanceof HTMLLabelElement && node.control instanceof HTMLInputElement ? node.control : node,
        );
        try {
          const native = nativeHandle.asElement();
          if (!native) throw new RuntimeError("checkbox_control_missing");
          const label = await element.evaluate((node) => node instanceof HTMLLabelElement && !!node.control);
          if (label && before.value === action.checked) {
            await dispatch();
          } else if (label) {
            await element.click({ trial: true, timeout: 3000 });
            await this.observations.validate(action.target);
            await dispatch();
            await element.click({ timeout: 3000 });
          } else {
            await dispatch();
            await native.setChecked(action.checked, { timeout: 3000 });
          }
        } finally {
          await nativeHandle.dispose();
        }
      } else {
        await dispatch();
        await moveAgentPointer(this.page, element, new AbortController().signal, Date.now() + 3000);
        // Some controlled comboboxes fetch suggestions on input but only open
        // their menu on a pointer event. Focus from fill() alone is insufficient.
        if (descriptor.kind === "combobox" && (await element.getAttribute("aria-expanded")) === "false") {
          await element.click({ timeout: 3000 });
          await this.observations.validate(action.target);
        }
        await this.trace("input.fill", () => element.fill(action.text, { timeout: 3000 }));
        if (descriptor.kind === "combobox") {
          await delay(350);
          return `Search text entered: ${action.text}. Selection is NOT committed. Inspect control.options then select_option with an exact visible option.`;
        }
      }
      let actual = await readControlState(element);
      if (action.type === "select_option") {
        const deadline = performance.now() + 1500;
        while (
          performance.now() < deadline &&
          (!actual.committed || !actual.valid || !fieldValueMatches(descriptor.kind, actual.value, expected))
        ) {
          await delay(50);
          actual = await readControlState(element);
        }
      }
      if (actual.committed && actual.valid)
        await this.written.remember(fieldKey(action.target.frameId, descriptor), element, actual.value);
      return actual.committed && actual.valid
        ? String(actual.value)
        : "field_unverified: inspect validation or selected state before finishing";
    } catch (error) {
      if (error instanceof ObservationError)
        throw new RuntimeError(`${error.message}${error.phase ? `:${error.phase}` : ""}`);
      throw error;
    } finally {
      await element.dispose();
    }
  }
}
