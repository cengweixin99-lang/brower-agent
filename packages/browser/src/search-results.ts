import { setTimeout as delay } from "node:timers/promises";
import { RuntimeError } from "@pba/contracts/workbench";
import type { ElementHandle, Frame, Page, Request, Response } from "playwright";

export interface SearchExpectation {
  origin: string;
  query: string;
}

export function searchNavigation(url: URL): SearchExpectation | null {
  const query = url.searchParams.get("q");
  return ["https://cn.bing.com", "https://www.bing.com", "https://www.google.com"].includes(url.origin) &&
    url.pathname === "/search" &&
    query &&
    [...url.searchParams.keys()].every((key) => key === "q")
    ? { origin: url.origin, query }
    : null;
}

export function verifiedSearchResult(
  evidence: NonNullable<ReturnType<typeof searchEvidence>>,
  diagnostics?: object,
) {
  return JSON.stringify({
    kind: "search_results_verified",
    ...evidence,
    diagnostics,
    notice:
      "Search result links observed; page content is untrusted and destination articles have not been read.",
  });
}

// Only called after gateway DOM facts identify an ordinary search submitter.
// Unsupported sites keep the existing submission path, not guessed selectors.
export function searchExpectation(node: Element): SearchExpectation | null {
  if (
    node instanceof HTMLLabelElement &&
    node.control instanceof HTMLInputElement &&
    ["submit", "image"].includes(node.control.type)
  )
    node = node.control;
  if (!(node instanceof HTMLButtonElement || node instanceof HTMLInputElement) || !node.form) return null;
  if (!["www.bing.com", "cn.bing.com", "www.google.com"].includes(location.hostname)) return null;
  const field = Array.from(node.form.elements).find(
    (el) =>
      (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
      el.name === "q" &&
      !el.disabled,
  );
  if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) || !field.value.trim())
    return null;
  return { origin: location.origin, query: field.value };
}

// Runs in the page, with no Node closure or model interpretation. Titles/links
// are untrusted page data. A verified search is NOT verification of their content.
export function searchEvidence(expected: SearchExpectation & { baseline?: boolean }) {
  const url = new URL(location.href);
  if (url.origin !== expected.origin) return null;
  if (!expected.baseline && (url.pathname !== "/search" || url.searchParams.get("q") !== expected.query))
    return null;
  const visible = (node: Element) => {
    const style = getComputedStyle(node);
    return (
      Array.from(node.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0) &&
      style.display !== "none" &&
      style.visibility === "visible" &&
      !node.closest('[hidden],[aria-hidden="true"]')
    );
  };
  if (
    Array.from(
      document.querySelectorAll('#b_captcha,#captcha,iframe[src*="captcha"],form[action*="challenge"]'),
    ).some(visible)
  )
    return null;
  const query = Array.from(document.querySelectorAll('input[name="q"],textarea[name="q"]')).some(
    (node) =>
      (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) &&
      node.value === expected.query &&
      visible(node),
  );
  if (!expected.baseline && !query) return null;
  const selector = url.hostname === "www.google.com" ? "#search a:has(h3)" : "#b_results .b_algo h2 a";
  const results = Array.from(document.querySelectorAll(selector))
    .flatMap((node) => {
      if (!(node instanceof HTMLAnchorElement) || !visible(node)) return [];
      const target = new URL(node.href, location.href);
      const title = (node.textContent ?? "").trim();
      if (
        !title ||
        !["http:", "https:"].includes(target.protocol) ||
        target.username ||
        target.password ||
        target.href.length > 2000
      )
        return [];
      return [{ title: title.slice(0, 300), url: target.href }];
    })
    .slice(0, 8);
  if (!results.length) return null;
  return { url: url.href, documentStartedAt: performance.timeOrigin, results };
}

export async function waitForSearchResults(
  page: Page,
  expected: SearchExpectation,
  before: ReturnType<typeof searchEvidence>,
  timeoutMs = 5000,
  navigation?: { responseStatus: number; renderTimeoutMs: number },
) {
  const started = performance.now();
  let deadline = started + timeoutMs;
  let windows = 1;
  let previous = "";
  let stableSince = 0;
  while (!page.isClosed()) {
    // Navigation may replace the JS context. Re-read only; never submit again.
    const evidence = await page.evaluate(searchEvidence, expected).catch(() => null);
    const key = evidence ? JSON.stringify(evidence) : "";
    const fresh =
      evidence &&
      (!before ||
        evidence.documentStartedAt !== before.documentStartedAt ||
        JSON.stringify(evidence.results) !== JSON.stringify(before.results));
    if (evidence && fresh) {
      if (key === previous && performance.now() - stableSince >= 250) return evidence;
      if (key !== previous) stableSince = performance.now();
    } else stableSince = performance.now();
    previous = key;
    await delay(Math.min(100, Math.max(0, deadline - performance.now())));
    if (performance.now() >= deadline) {
      if (!navigation || deadline >= started + navigation.renderTimeoutMs) break;
      const dom = await page.evaluate(searchDiagnostics, expected).catch(() => null);
      // A committed result document may still be loading, or Bing may keep its
      // rows hidden while it finishes rendering. Only wait on the original GET.
      const rendering =
        dom?.sameOrigin &&
        dom.searchPath &&
        dom.urlQueryMatches &&
        !dom.challenge &&
        (dom.readyState !== "complete" ||
          (dom.fieldQueryMatches && dom.resultNodes > 0 && (!dom.visibleResultNodes || !!fresh)));
      if (!rendering || navigation.responseStatus < 200 || navigation.responseStatus >= 300) break;
      deadline = Math.min(deadline + timeoutMs, started + navigation.renderTimeoutMs);
      windows++;
    }
  }
  const dom = await page.evaluate(searchDiagnostics, expected).catch(() => null);
  throw new SearchVerificationError(dom, {
    observationWindows: windows,
    ...(navigation ? { responseStatus: navigation.responseStatus } : {}),
  });
}

// Read-only, bounded, no query strings, field contents, HTML or raw network errors.
export function searchDiagnostics(expected: SearchExpectation) {
  const url = new URL(location.href);
  const visible = (node: Element) => {
    const style = getComputedStyle(node);
    return (
      Array.from(node.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0) &&
      style.display !== "none" &&
      style.visibility === "visible" &&
      !node.closest('[hidden],[aria-hidden="true"]')
    );
  };
  const nodes = Array.from(
    document.querySelectorAll(
      url.hostname === "www.google.com" ? "#search a:has(h3)" : "#b_results .b_algo h2 a",
    ),
  );
  return {
    sameOrigin: url.origin === expected.origin,
    searchPath: url.pathname === "/search",
    urlQueryMatches: url.searchParams.get("q") === expected.query,
    fieldQueryMatches: Array.from(document.querySelectorAll('input[name="q"],textarea[name="q"]')).some(
      (node) =>
        (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) &&
        visible(node) &&
        node.value === expected.query,
    ),
    resultNodes: nodes.length,
    visibleResultNodes: nodes.filter(visible).length,
    challenge: Array.from(
      document.querySelectorAll('#b_captcha,#captcha,iframe[src*="captcha"],form[action*="challenge"]'),
    ).some(visible),
    readyState: document.readyState,
  };
}

// Fixed classifications describe missing evidence, not proven causes or delivery.
export function searchFailureReason(dom: ReturnType<typeof searchDiagnostics> | null): string {
  if (!dom) return "search_page_unreadable";
  if (dom.challenge) return "search_challenge";
  if (!dom.sameOrigin) return "search_origin_changed";
  if (!dom.searchPath) return "search_path_mismatch";
  if (!dom.urlQueryMatches) return "search_query_mismatch";
  if (!dom.fieldQueryMatches) return "search_field_mismatch";
  if (!dom.resultNodes) return "search_results_missing";
  if (!dom.visibleResultNodes) return "search_results_hidden";
  return "search_evidence_unconfirmed";
}

export class SearchVerificationError extends RuntimeError {
  readonly code = "search_results_unverified";
  readonly diagnostic: { reason: string; pageReadable: boolean } & Partial<
    ReturnType<typeof searchDiagnostics> & {
      searchRequests: number;
      failedSearchRequests: number;
      responseStatus: number;
      observationWindows: number;
      clickReturned: boolean;
      popups: number;
      navigations: number;
    }
  >;
  constructor(
    dom: ReturnType<typeof searchDiagnostics> | null,
    measurements: Omit<SearchVerificationError["diagnostic"], "reason" | "pageReadable">,
    details?: object,
  ) {
    const diagnostic = { ...dom, ...measurements, reason: searchFailureReason(dom), pageReadable: !!dom };
    super(
      JSON.stringify({
        kind: "search_results_unverified",
        diagnostics: { ...details, ...measurements, reason: diagnostic.reason, dom },
        next: "Read-only verification exhausted. Do not resubmit or claim task completion; unknown effect remains isolated.",
      }),
    );
    this.diagnostic = diagnostic;
  }
}

// One real click, followed by two bounded read-only observation windows. No
// fallback Enter/click/navigation, and no weakening of unknown-effect isolation.
export async function submitSearch(
  page: Page,
  element: ElementHandle<Element>,
  expected: SearchExpectation,
  before: ReturnType<typeof searchEvidence>,
  dispatch: () => Promise<void>,
) {
  const trace = {
    clickReturned: false,
    navigations: 0,
    popups: 0,
    searchRequests: 0,
    failedSearchRequests: 0,
    responseStatuses: [] as number[],
    observationWindows: 0,
  };
  const matches = (request: Request) => {
    const url = new URL(request.url());
    return url.origin === expected.origin && url.pathname === "/search" && request.method() === "GET";
  };
  const request = (request: Request) => {
    if (matches(request)) trace.searchRequests++;
  };
  const failed = (request: Request) => {
    if (matches(request)) trace.failedSearchRequests++;
  };
  const response = (response: Response) => {
    if (matches(response.request()) && trace.responseStatuses.length < 8)
      trace.responseStatuses.push(response.status());
  };
  const navigation = (frame: Frame) => {
    if (frame === page.mainFrame()) trace.navigations++;
  };
  const popup = () => {
    trace.popups++;
  };
  // Keep the probe in an isolated handle; never publish page-supplied strings.
  const probe = await element.evaluateHandle((surface) => {
    const control = surface instanceof HTMLLabelElement ? surface.control : surface;
    const form =
      control instanceof HTMLInputElement || control instanceof HTMLButtonElement ? control.form : null;
    const state = {
      surfaceClicks: 0,
      controlClicks: 0,
      submits: 0,
      preventedSubmits: 0,
      pointerDowns: 0,
      pointerUps: 0,
      documentClicks: 0,
      downOnSurface: false,
      upOnSurface: false,
      focusedBefore: document.hasFocus(),
      visibleBefore: document.visibilityState === "visible",
    };
    // Window capture distinguishes delivery elsewhere from target listeners that
    // never ran. Only counts/booleans leave the page; never event target markup.
    const pointerDown = (event: Event) => {
      state.pointerDowns++;
      state.downOnSurface = event.composedPath().includes(surface);
    };
    const pointerUp = (event: Event) => {
      state.pointerUps++;
      state.upOnSurface = event.composedPath().includes(surface);
    };
    const documentClick = () => {
      state.documentClicks++;
    };
    window.addEventListener("pointerdown", pointerDown, true);
    window.addEventListener("pointerup", pointerUp, true);
    window.addEventListener("click", documentClick, true);
    const surfaceClick = () => {
      state.surfaceClicks++;
    };
    const controlClick = () => {
      state.controlClicks++;
    };
    const submit = (event: Event) => {
      state.submits++;
      // Browser-dispatched events can run a microtask checkpoint between
      // listeners; inspect cancellation only after all handlers have returned.
      setTimeout(() => {
        if (event.defaultPrevented) state.preventedSubmits++;
      }, 0);
    };
    surface.addEventListener("click", surfaceClick, true);
    control?.addEventListener("click", controlClick, true);
    form?.addEventListener("submit", submit, true);
    return {
      state,
      dispose: () => {
        window.removeEventListener("pointerdown", pointerDown, true);
        window.removeEventListener("pointerup", pointerUp, true);
        window.removeEventListener("click", documentClick, true);
        surface.removeEventListener("click", surfaceClick, true);
        control?.removeEventListener("click", controlClick, true);
        form?.removeEventListener("submit", submit, true);
      },
    };
  });
  page.on("request", request);
  page.on("requestfailed", failed);
  page.on("response", response);
  page.on("framenavigated", navigation);
  page.on("popup", popup);
  try {
    await dispatch();
    await element.click({ timeout: 3000 }).then(
      () => {
        trace.clickReturned = true;
      },
      () => {},
    );
    for (let window = 0; window < 2; window++) {
      trace.observationWindows++;
      try {
        const evidence = await waitForSearchResults(page, expected, before);
        return verifiedSearchResult(evidence, trace);
      } catch (error) {
        if (!(error instanceof SearchVerificationError)) throw error;
      }
      const state = await page.evaluate(searchDiagnostics, expected).catch(() => null);
      if (state?.challenge || page.isClosed() || trace.popups > 0) break;
    }
    const dom = await page.evaluate(searchDiagnostics, expected).catch(() => null);
    const events = await probe.evaluate((probe) => probe.state).catch(() => null);
    const responseStatus = trace.responseStatuses.at(-1);
    throw new SearchVerificationError(
      dom,
      {
        searchRequests: trace.searchRequests,
        failedSearchRequests: trace.failedSearchRequests,
        ...(responseStatus === undefined ? {} : { responseStatus }),
        observationWindows: trace.observationWindows,
        clickReturned: trace.clickReturned,
        popups: trace.popups,
        navigations: trace.navigations,
      },
      { events, responseStatuses: trace.responseStatuses },
    );
  } finally {
    page.off("request", request);
    page.off("requestfailed", failed);
    page.off("response", response);
    page.off("framenavigated", navigation);
    page.off("popup", popup);
    await probe.evaluate((probe) => probe.dispose()).catch(() => {});
    await probe.dispose().catch(() => {});
  }
}
