import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { type ArticleChunk, RuntimeError } from "@pba/contracts/workbench";
import type { Page } from "playwright";

// Visible rendered text only; do not extract authentication or challenge pages.
export function articleDocument() {
  if (!/^https?:$/.test(location.protocol) || /(^|\.)(bing|google)\.com$/.test(location.hostname))
    return null;
  // Public docs may load an invisible reCAPTCHA helper after the first chunk.
  // Its mere presence is not a challenge. Still refuse visible login/challenge UI.
  if (
    [...document.querySelectorAll('input[type=password],#b_captcha,#captcha,iframe[src*="captcha"]')].some(
      (node) =>
        node instanceof HTMLElement && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
    )
  )
    return null;
  if (
    /请进行安全验证|security verification|^just a moment|^access denied|^attention required|^404|^403|^50[0234]|服务暂时不可用|service unavailable|bad gateway|gateway timeout/i.test(
      document.title,
    )
  )
    return null;
  const candidates = [...document.querySelectorAll("main,[role=main],article,#content")].filter(
    (el): el is HTMLElement =>
      el instanceof HTMLElement &&
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility === "visible",
  );
  let node: HTMLElement | null = null;
  let bestLen = -1;
  for (const candidate of candidates) {
    // biome-ignore lint/performance/useDomNodeTextContent: Only rendered text is evidence.
    const len = candidate.innerText.trim().length;
    if (len > bestLen) {
      bestLen = len;
      node = candidate;
    }
  }
  if (!node || bestLen < 40) node = document.body;
  if (
    !(node instanceof HTMLElement) ||
    !node.getClientRects().length ||
    getComputedStyle(node).visibility !== "visible"
  )
    return null;
  // biome-ignore lint/performance/useDomNodeTextContent: Only rendered text is evidence.
  const text = node.innerText.trim();
  if (/请完成.{0,8}安全验证|please complete.{0,12}security verification/i.test(text.slice(0, 500)))
    return null;
  const cjk = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0;
  if (
    text.length + cjk * 2 < 100 ||
    /^(access denied|just a moment|verify you are human|网页无法访问|502 bad gateway|503 service unavailable|服务暂时不可用|页面不存在)/i.test(
      text,
    )
  )
    return null;
  const url = new URL(location.href);
  url.hash = "";
  return { url: url.href, title: document.title, text };
}

export async function readArticle(page: Page, offset: number, expectedHash?: string): Promise<string> {
  let previous = "";
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline && !page.isClosed()) {
    const doc = await page.evaluate(articleDocument).catch(() => null);
    if (doc) {
      const hash = createHash("sha256").update(`${doc.url}\n${doc.text}`).digest("hex");
      if (hash === previous) {
        if (expectedHash && hash !== expectedHash) throw new RuntimeError("article_changed_restart_at_zero");
        if (offset > 0 && !expectedHash) throw new RuntimeError("article_hash_required");
        if (offset >= doc.text.length) throw new RuntimeError("article_offset_out_of_range");
        const end = Math.min(offset + 6000, doc.text.length);
        const chunk: ArticleChunk = {
          kind: "article_chunk",
          url: doc.url,
          title: doc.title,
          hash,
          offset,
          end,
          total: doc.text.length,
          text: doc.text.slice(offset, end),
          nextOffset: end < doc.text.length ? end : null,
        };
        return JSON.stringify(chunk);
      }
      previous = hash;
    }
    await delay(300);
  }
  throw new RuntimeError("article_unavailable_choose_another_source");
}
