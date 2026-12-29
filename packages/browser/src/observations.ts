import { randomUUID } from "node:crypto";
import {
  type ElementTarget,
  type ObservationIdentity,
  type ObservationSnapshot,
  type ObservedFrame,
  parseObservationSnapshot,
} from "@pba/contracts/observation";
import type { ElementHandle, Frame, JSHandle, Page } from "playwright";

interface FrameState {
  document: Document;
  revision: number;
  observer: MutationObserver;
  nodes: Element[];
  signatures: string[];
  signature(node: Element): string;
  data: { text: string; elements: { role: string; name: string; href?: string }[]; truncated: boolean };
}
interface FrameReference {
  frame: Frame;
  info: ObservedFrame;
  handle: JSHandle<FrameState>;
}
interface CurrentObservation {
  snapshot: ObservationSnapshot;
  generation: number;
  refs: FrameReference[];
}
export class ObservationError extends Error {
  readonly statusCode = 409;
  readonly phase: string | undefined;
  constructor(
    code:
      | "stale_observation"
      | "observation_changed"
      | "observation_busy"
      | "observation_unavailable"
      | "target_missing",
    phase?: string,
  ) {
    super(code);
    this.phase = phase;
  }
}

// Serialized by Playwright into the page. Keep the collector self-contained and bounded.
function collectFrame(limits: { text: number; elements: number }): FrameState {
  const nodes: Element[] = [];
  const data: FrameState["data"] = { text: "", elements: [], truncated: false };
  let viewportText = "";
  const viewportLimit = 1800;
  const state: FrameState = {
    document,
    revision: 0,
    observer: new MutationObserver(() => {
      state.revision++;
    }),
    nodes,
    signatures: [],
    signature: (node) =>
      JSON.stringify([
        node.tagName,
        role(node),
        name(node),
        node.getAttribute("href"),
        node.getAttribute("type"),
        node instanceof HTMLLabelElement ? node.htmlFor : null,
        node instanceof HTMLLabelElement ? node.control?.id : null,
        node instanceof HTMLLabelElement ? node.control?.getAttribute("type") : null,
        node instanceof HTMLLabelElement ? node.control?.matches(":disabled,[aria-disabled='true']") : null,
      ]),
    data,
  };
  state.observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const roots: Node[] = [document.body ?? document.documentElement];
  let inspected = 0;
  function visible(element: Element): boolean {
    if (element.closest("[hidden],[inert],[aria-hidden='true'],script,style,template")) return false;
    const style = getComputedStyle(element);
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.visibility !== "collapse" &&
      Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0)
    );
  }
  function role(element: Element): string {
    const explicit = element.getAttribute("role");
    if (explicit) return explicit.slice(0, 100);
    if (element instanceof HTMLElement && element.isContentEditable) return "textbox";
    if (element instanceof HTMLInputElement) {
      if (element.type === "checkbox") return "checkbox";
      if (element.type === "radio") return "radio";
      if (["button", "submit", "reset"].includes(element.type)) return "button";
      return "textbox";
    }
    return (
      (
        { A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox", SUMMARY: "button" } as Record<
          string,
          string
        >
      )[element.tagName] ?? "button"
    );
  }
  function name(element: Element): string {
    // Preserve the close control's context: a bare "关闭" is ambiguous among
    // page chrome. This is a display label, not a permission decision.
    if (
      element instanceof HTMLImageElement &&
      ["cn.bing.com", "www.bing.com"].includes(location.hostname) &&
      element.matches("#idCont #id_h #id_qrcode_popup_container img.id_qrcode_close") &&
      /^(关闭|關閉|Close)$/i.test(element.getAttribute("title") ?? "") &&
      /下载|下載|download/i.test(element.parentElement?.textContent ?? "") &&
      !/登录|登入|sign.?in|log.?in|验证码|verification/i.test(element.parentElement?.textContent ?? "")
    )
      return "关闭必应手机版下载推广浮层";
    const root = element.getRootNode();
    const labelled = (element.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .slice(0, 20)
      .map((id) =>
        root instanceof Document || root instanceof ShadowRoot
          ? (root.getElementById(id)?.textContent ?? "")
          : "",
      )
      .join(" ")
      .trim();
    const labels =
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement
        ? Array.from(element.labels ?? [])
            .map((label) => {
              // Wrapped selects/textareas contain values and option text, not label text.
              const copy = label.cloneNode(true);
              if (!(copy instanceof Element)) return "";
              for (const control of copy.querySelectorAll("input,select,textarea,button")) control.remove();
              return copy.textContent ?? "";
            })
            .join(" ")
        : "";
    // Some forms render a sibling paragraph or form-item label instead of an associated <label>.
    // Only infer within a small container holding exactly this one visible
    // control. Never use input values, hidden errors, or a whole form's text.
    let nearbyLabel = "";
    const isCombobox = element.getAttribute("role") === "combobox";
    if ((element.matches("input,textarea,select") || isCombobox) && !labelled && !labels?.trim()) {
      const formItem = element.closest(
        '[class*="form-item" i],[class*="formItem" i],[class*="form-field" i],[class*="field-item" i]',
      );
      if (formItem && !formItem.matches("form,body,html")) {
        const labelEl = Array.from(
          formItem.querySelectorAll('label,[class*="label" i],[class*="title" i],dt'),
        ).find(
          (candidate) =>
            visible(candidate) &&
            !candidate.contains(element) &&
            !element.contains(candidate) &&
            !candidate.matches('[class*="error" i],[class*="tip" i],[class*="placeholder" i]'),
        );
        if (labelEl instanceof HTMLElement) {
          // biome-ignore lint/performance/useDomNodeTextContent: Hidden validation text must not become a label.
          const value = labelEl.innerText.replace(/\*/g, "").replace(/\s+/g, " ").trim();
          if (value && value.length <= 120) nearbyLabel = value;
        }
      }
      if (!nearbyLabel && element.matches("input,textarea,select")) {
        let parent = element.parentElement;
        for (let depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
          if (parent.matches("form,body,html")) break;
          const controls = Array.from(parent.querySelectorAll("input,textarea,select")).filter(visible);
          if (controls.length !== 1 || controls[0] !== element) break;
          const candidates = Array.from(parent.children).filter(
            (child) => child.matches("p,label,dt") && visible(child) && !child.contains(element),
          );
          if (candidates.length !== 1) continue;
          const candidate = candidates[0];
          if (!(candidate instanceof HTMLElement)) continue;
          // biome-ignore lint/performance/useDomNodeTextContent: Hidden validation text must not become a label.
          const value = candidate.innerText.replace(/\s+/g, " ").trim();
          if (value && value.length <= 200) nearbyLabel = value;
          break;
        }
      }
    }
    // Input values are intentionally excluded, especially passwords and prefilled sensitive fields.
    const text =
      element instanceof HTMLElement &&
      !(element instanceof HTMLInputElement) &&
      !(element instanceof HTMLTextAreaElement)
        ? // biome-ignore lint/performance/useDomNodeTextContent: Only visible control text should become a label.
          element.innerText
        : "";
    return (
      labelled ||
      element.getAttribute("aria-label") ||
      labels ||
      element.getAttribute("alt") ||
      text ||
      element.getAttribute("title") ||
      nearbyLabel ||
      element.getAttribute("placeholder") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 1000);
  }
  function linkHref(element: Element): string | undefined {
    const anchor = element instanceof HTMLAnchorElement ? element : element.closest("a[href]");
    if (!(anchor instanceof HTMLAnchorElement)) return undefined;
    const raw = anchor.getAttribute("href")?.trim();
    if (!raw || raw.startsWith("#") || /^(javascript|mailto|tel|data):/i.test(raw)) return undefined;
    try {
      const url = new URL(anchor.href, location.href);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return undefined;
      return url.href.length <= 2000 ? url.href : undefined;
    } catch {
      return undefined;
    }
  }
  const interactive =
    "a[href],button,input:not([type='hidden']):not([type='password']),textarea,select,summary,[contenteditable]:not([contenteditable='false']),[role='button'],[role='link'],[role='checkbox'],[role='radio'],[role='textbox'],[role='combobox'],[role='option'],[tabindex]:not([tabindex='-1'])";
  for (let rootIndex = 0; rootIndex < roots.length; rootIndex++) {
    const root = roots[rootIndex];
    if (!root) continue;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      if (++inspected > 20_000) {
        data.truncated = true;
        return state;
      }
      if (node instanceof Element && visible(node)) {
        if (node.shadowRoot) {
          roots.push(node.shadowRoot);
          state.observer.observe(node.shadowRoot, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
        }
        if (
          (node.matches(interactive) ||
            (node instanceof HTMLImageElement &&
              !!name(node) &&
              getComputedStyle(node).cursor === "pointer") ||
            // Custom controls often have no role/tabindex (e.g. div.login-btn).
            // Expose short, named pointer leaves, without making enclosing cards
            // or ordinary text actionable. Observation never grants permission.
            (node instanceof HTMLElement &&
              node.matches("div,span,li") &&
              node.children.length === 0 &&
              !node.parentElement?.closest(interactive) &&
              getComputedStyle(node).cursor === "pointer" &&
              name(node).length > 0 &&
              name(node).length <= 200) ||
            (node instanceof HTMLLabelElement &&
              node.control instanceof HTMLInputElement &&
              ["submit", "image"].includes(node.control.type) &&
              !node.control.matches(":disabled,[aria-disabled='true']"))) &&
          !node.matches(":disabled,[aria-disabled='true'],input[type='password']") &&
          !(
            location.origin === "https://careers.tencent.com" &&
            location.pathname === "/resume.html" &&
            node.matches("input.el-select__input") &&
            node.closest(".expect-Work-Cities-select")
          )
        ) {
          if (nodes.length < limits.elements) {
            nodes.push(node);
            state.signatures.push(state.signature(node));
            const href = linkHref(node);
            data.elements.push({ role: role(node), name: name(node), ...(href ? { href } : {}) });
          } else data.truncated = true;
        }
      } else if (
        node.nodeType === Node.TEXT_NODE &&
        node.parentElement &&
        visible(node.parentElement) &&
        !node.parentElement.closest("textarea,select")
      ) {
        const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
        if (text) {
          if (viewportText.length < viewportLimit) {
            const rect = node.parentElement.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && rect.bottom > -100 && rect.top < innerHeight + 100) {
              const nextViewport = `${viewportText}${text}\n`;
              viewportText =
                nextViewport.length <= viewportLimit ? nextViewport : nextViewport.slice(0, viewportLimit);
            }
          }
          const combined = `${data.text}${text}\n`;
          if (combined.length <= limits.text) data.text = combined;
          else {
            data.truncated = true;
            const marker = "\n[... omitted ...]\n";
            const head = Math.floor((limits.text - marker.length) / 3);
            // Keep recent replies/status at the end of long documents. A
            // first-N-only collector cannot recover them by scrolling.
            data.text =
              limits.text <= marker.length
                ? combined.slice(-limits.text || combined.length)
                : combined.slice(0, head) + marker + combined.slice(-(limits.text - marker.length - head));
          }
        }
      }
      node = walker.nextNode();
    }
  }
  const scroller = document.scrollingElement ?? document.documentElement;
  const scrollPos = Math.round(scroller?.scrollTop ?? 0);
  const scrollMax = Math.max(0, Math.round((scroller?.scrollHeight ?? 0) - (scroller?.clientHeight ?? 0)));
  if (scrollPos > 40 && scrollMax > 200 && viewportText.trim()) {
    const header = `[Viewport scroll ${scrollPos}/${scrollMax}]\n${viewportText.trim()}\n[Page excerpt]\n`;
    const room = Math.max(0, limits.text - header.length);
    data.text = header + (data.text.length > room ? data.text.slice(-room) : data.text);
  }
  return state;
}

export class PageObservations {
  private readonly page: Page;
  private readonly tabId: string;
  private readonly interactive: boolean;
  private readonly ids = new WeakMap<Frame, { frameId: string; documentId: string }>();
  private generation = 0;
  private sequence = 0;
  private readonly identities = new Map<string, JSHandle<WeakMap<Element, string>>>();
  private busy = false;
  private disposed = false;
  private current: CurrentObservation | null = null;
  private readonly navigated = (frame: Frame): void => {
    const prior = this.ids.get(frame);
    this.ids.set(frame, { frameId: prior?.frameId ?? randomUUID(), documentId: randomUUID() });
    this.generation++;
  };
  private readonly changed = (): void => {
    this.generation++;
  };
  constructor(page: Page, tabId: string, interactive = false) {
    this.page = page;
    this.tabId = tabId;
    this.interactive = interactive;
    page.on("framenavigated", this.navigated);
    page.on("frameattached", this.changed);
    page.on("framedetached", this.changed);
  }
  private frameInfo(frame: Frame): ObservedFrame {
    let value = this.ids.get(frame);
    if (!value) {
      value = { frameId: randomUUID(), documentId: randomUUID() };
      this.ids.set(frame, value);
    }
    const parent = frame.parentFrame();
    return { ...value, parentFrameId: parent ? this.frameInfo(parent).frameId : null, url: frame.url() };
  }
  private async release(refs: FrameReference[]): Promise<void> {
    await Promise.all(
      refs.map(async ({ handle }) => {
        await handle.evaluate((state) => state.observer.disconnect()).catch(() => {});
        await handle.dispose().catch(() => {});
      }),
    );
  }
  async invalidate(observationId?: string): Promise<void> {
    const previous = this.current;
    if (!previous || (observationId && previous.snapshot.observation.observationId !== observationId)) return;
    this.current = null;
    await this.release(previous.refs);
  }
  private async unchanged(refs: FrameReference[], generation: number): Promise<boolean> {
    if (this.disposed || this.page.isClosed() || this.generation !== generation) return false;
    try {
      for (const { handle, frame } of refs) {
        if (
          frame.isDetached() ||
          !(await handle.evaluate((state, interactive) => {
            if (state.observer.takeRecords().length) state.revision++;
            return state.document === document && (interactive || state.revision === 0);
          }, this.interactive))
        )
          return false;
      }
      return this.generation === generation;
    } catch {
      return false;
    }
  }
  async capture(
    identity: ObservationIdentity,
    options?: { includeScreenshot?: boolean },
  ): Promise<{ snapshot: ObservationSnapshot; screenshot: Buffer | null }> {
    if (this.busy) throw new ObservationError("observation_busy");
    if (this.disposed || this.page.isClosed()) throw new ObservationError("observation_unavailable");
    this.busy = true;
    const refs: FrameReference[] = [];
    let phase = "collect";
    try {
      await this.invalidate();
      const documents = new Set(this.page.frames().map((frame) => this.frameInfo(frame).documentId));
      for (const [id, handle] of this.identities)
        if (!documents.has(id)) {
          await handle.dispose().catch(() => {});
          this.identities.delete(id);
        }
      const generation = this.generation;
      const frameQueue = [this.page.mainFrame()];
      const elements: ObservationSnapshot["observation"]["elements"] = [];
      let text = "";
      let truncated = false;
      for (let index = 0; index < frameQueue.length; index++) {
        const frame = frameQueue[index];
        if (!frame) continue;
        if (refs.length >= 20) {
          truncated = true;
          break;
        }
        if (frame.parentFrame()) {
          const element = await frame.frameElement();
          const visible = await element.isVisible();
          await element.dispose();
          if (!visible) continue;
        }
        if (!/^(https?:|about:blank$|about:srcdoc$)/.test(frame.url())) {
          truncated = true;
          continue;
        }
        const info = this.frameInfo(frame);
        const handle = await frame.evaluateHandle(collectFrame, {
          text: 30_000 - text.length,
          elements: 1000 - elements.length,
        });
        refs.push({ frame, handle, info });
        const data = await handle.evaluate((state) => state.data);
        text += data.text;
        truncated ||= data.truncated;
        for (const [elementIndex, element] of data.elements.entries())
          elements.push({ ...element, frameId: info.frameId, elementId: `element-${elementIndex}` });
        frameQueue.push(...frame.childFrames());
      }
      const main = refs[0];
      if (!main) throw new ObservationError("observation_unavailable");
      const title = (await this.page.title()).slice(0, 2000);
      phase = "screenshot";
      const screenshot = options?.includeScreenshot
        ? await this.page
            .screenshot({
              type: "png",
              timeout: this.interactive ? 1000 : 5000,
              fullPage: false,
              mask: this.page.frames().map((frame) => frame.locator("input[type=password]")),
              maskColor: "#000000",
            })
            .catch((error: unknown) => {
              // A slow font/resource must not turn a confirmed browser action into an
              // unknown outcome. The native view remains live; text/targets are still
              // validated below, and no screenshot evidence is claimed when it failed.
              if (this.interactive && !this.page.isClosed()) return null;
              throw error;
            })
        : null;
      if (!(await this.unchanged(refs, generation)))
        throw new ObservationError("observation_changed", "validate");
      phase = "parse";
      const snapshot = parseObservationSnapshot({
        observation: {
          protocolVersion: 1,
          ...identity,
          tabId: this.tabId,
          observationId: randomUUID(),
          documentId: main.info.documentId,
          capturedAt: Date.now(),
          url: main.info.url,
          title,
          text,
          screenshotArtifactId: screenshot ? randomUUID() : null,
          elements,
        },
        sequence: ++this.sequence,
        frames: refs.map(({ info }) => info),
        truncated,
      });
      this.current = { snapshot, generation, refs };
      return { snapshot, screenshot };
    } catch (error) {
      await this.release(refs);
      if (error instanceof ObservationError) throw error;
      throw new ObservationError("observation_unavailable", phase);
    } finally {
      this.busy = false;
    }
  }
  async validate(target: ElementTarget): Promise<void> {
    const current = this.current;
    if (!current) throw new ObservationError("stale_observation", "observation_missing");
    if (current.snapshot.observation.observationId !== target.observationId)
      throw new ObservationError("stale_observation", "observation_id_mismatch");
    if (current.snapshot.observation.documentId !== target.documentId)
      throw new ObservationError("stale_observation", "document_id_mismatch");
    const reference = current.refs.find(({ info }) => info.frameId === target.frameId);
    // Interactive actions bind to the main document and the target's ancestry,
    // not unrelated ad/telemetry frames. Strict snapshots retain global fencing.
    const ancestry = new Set<Frame>();
    for (let frame = reference?.frame; frame; frame = frame.parentFrame() ?? undefined) ancestry.add(frame);
    const relevant = this.interactive
      ? current.refs.filter(({ frame }) => ancestry.has(frame) || frame === this.page.mainFrame())
      : current.refs;
    if (
      relevant.some(
        ({ frame, info }) => frame.isDetached() || this.frameInfo(frame).documentId !== info.documentId,
      ) ||
      !(await this.unchanged(relevant, this.interactive ? this.generation : current.generation))
    )
      throw new ObservationError("stale_observation", "document_or_frame_changed");
    const element = current.snapshot.observation.elements.find(
      (element) => element.frameId === target.frameId && element.elementId === target.elementId,
    );
    if (!reference || !element) throw new ObservationError("target_missing");
    const index = Number(target.elementId.slice("element-".length));
    const present = await reference.handle
      .evaluate((state, index) => {
        const node = state.nodes[index];
        if (!node?.isConnected) return "node_detached";
        if (node.ownerDocument !== document) return "node_document_changed";
        if (state.signature(node) !== state.signatures[index]) return "signature_changed";
        if (node.matches(":disabled,[aria-disabled='true']")) return "node_disabled";
        const style = getComputedStyle(node);
        if (
          !Array.from(node.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0) ||
          style.display === "none" ||
          style.visibility === "hidden" ||
          style.visibility === "collapse" ||
          node.closest("[hidden],[inert],[aria-hidden='true']")
        )
          return "node_not_visible";
        return null;
      }, index)
      .catch(() => "target_evaluation_unavailable");
    if (present) throw new ObservationError("stale_observation", present);
  }
  // Observation element IDs are local array indexes, never durable node IDs.
  // Map a retained node into the fresh snapshot without weakening target validation.
  async targetForNode(node: ElementHandle<Element>, frameId: string): Promise<ElementTarget | null> {
    const current = this.current;
    const reference = current?.refs.find(({ info }) => info.frameId === frameId);
    if (!current || !reference) return null;
    const index = await reference.handle
      .evaluate((state, node) => state.nodes.indexOf(node), node)
      .catch(() => -1);
    if (index < 0) return null;
    const target = {
      observationId: current.snapshot.observation.observationId,
      documentId: current.snapshot.observation.documentId,
      frameId,
      elementId: `element-${index}`,
    };
    await this.validate(target);
    return target;
  }
  async identity(target: ElementTarget): Promise<string> {
    await this.validate(target);
    const ref = this.current?.refs.find((r) => r.info.frameId === target.frameId);
    if (!ref) throw new ObservationError("target_missing");
    const documentId = ref.info.documentId;
    let identities = this.identities.get(documentId);
    if (!identities) {
      identities = await ref.frame.evaluateHandle(() => new WeakMap<Element, string>());
      this.identities.set(documentId, identities);
    }
    const key = await ref.handle.evaluate(
      (state, { identities, index, fresh }) => {
        const node = state.nodes[index];
        if (!node) throw new Error("target_missing");
        let key = identities.get(node);
        if (!key) {
          key = fresh;
          identities.set(node, key);
        }
        return key;
      },
      { identities, index: Number(target.elementId.slice(8)), fresh: randomUUID() },
    );
    return `${documentId}/${key}`;
  }
  async evaluateFrameNodes<T, A>(
    frameId: string,
    evaluator: (state: { nodes: Element[] }, arg: A) => T,
    arg: A,
  ): Promise<T | null> {
    const current = this.current;
    if (!current || this.disposed || this.page.isClosed()) return null;
    const reference = current.refs.find(({ info }) => info.frameId === frameId);
    if (!reference || reference.frame.isDetached()) return null;
    try {
      return await reference.handle.evaluate(
        evaluator as (state: FrameState, arg: unknown) => T,
        arg as unknown,
      );
    } catch {
      return null;
    }
  }
  async resolve(target: ElementTarget): Promise<ElementHandle<Element>> {
    await this.validate(target);
    const reference = this.current?.refs.find(({ info }) => info.frameId === target.frameId);
    if (!reference) throw new ObservationError("stale_observation");
    const handle = await reference.handle.evaluateHandle(
      (state, index) => state.nodes[index],
      Number(target.elementId.slice("element-".length)),
    );
    const element = handle.asElement();
    if (!element) {
      await handle.dispose();
      throw new ObservationError("target_missing");
    }
    return element;
  }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.page.off("framenavigated", this.navigated);
    this.page.off("frameattached", this.changed);
    this.page.off("framedetached", this.changed);
    await this.invalidate();
    for (const handle of this.identities.values()) await handle.dispose().catch(() => {});
    this.identities.clear();
  }
}
