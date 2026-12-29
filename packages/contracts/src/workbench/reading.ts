import type { Action, BrowserAction } from "./index.ts";

export function readOnlyAction(action: BrowserAction): boolean {
  return [
    "form_plan",
    "verify_form",
    "verify_application",
    "navigate",
    "open_tab",
    "switch_tab",
    "close_tab",
    "read_page",
    "extract",
    "wait",
    "scroll",
  ].includes(action.type);
}

export function requiredArticles(goal: string): number {
  if (
    !/正文|全文|(?:读完|阅读).*(?:篇|文章|网页|页面)|(?:篇|文章|网页|页面).*(?:读完|阅读)|read.*(?:article|page|source)/i.test(
      goal,
    )
  )
    return 0;
  const match = goal.match(
    /([一二两三四五六七八九十\d]+|one|two|three|four|five|six|seven|eight|nine|ten)\s*(?:篇|个结果|个页面|articles?|pages?|sources?)/i,
  );
  const numbers: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
    十: 10,
  };
  if (!match) return 1;
  const value = match[1]?.toLowerCase() ?? "";
  const count = numbers[value] ?? Number(value);
  return Number.isSafeInteger(count) && count > 0 ? count : 1;
}

export interface ArticleChunk {
  kind: "article_chunk";
  url: string;
  title: string;
  hash: string;
  offset: number;
  end: number;
  total: number;
  text: string;
  nextOffset: number | null;
}

export const MIN_READABLE_ARTICLE_SCORE = 100;

export function readableArticleLength(text: string): number {
  const cjk = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0;
  return text.length + cjk * 2;
}

export function readingProgress(actions: Pick<Action, "request" | "outcome" | "result">[]) {
  const documents = new Map<
    string,
    { url: string; hash: string; total: number; ranges: [number, number][] }
  >();
  for (const action of actions) {
    if (action.request.type !== "read_page" || action.outcome !== "succeeded" || !action.result) continue;
    let chunk: ArticleChunk;
    try {
      chunk = JSON.parse(action.result) as ArticleChunk;
    } catch {
      continue;
    }
    const shortComplete =
      chunk.offset === 0 &&
      chunk.end === chunk.total &&
      typeof chunk.text === "string" &&
      readableArticleLength(chunk.text) >= MIN_READABLE_ARTICLE_SCORE;
    if (
      chunk.kind !== "article_chunk" ||
      typeof chunk.title !== "string" ||
      /请进行安全验证|security verification|^just a moment|^access denied|^attention required|^404|^403|^50[0234]|服务暂时不可用|service unavailable|bad gateway|gateway timeout/i.test(
        chunk.title,
      ) ||
      typeof chunk.url !== "string" ||
      typeof chunk.hash !== "string" ||
      !Number.isSafeInteger(chunk.total) ||
      (chunk.total < 200 && !shortComplete) ||
      !Number.isSafeInteger(chunk.offset) ||
      !Number.isSafeInteger(chunk.end) ||
      chunk.offset < 0 ||
      chunk.end > chunk.total ||
      chunk.end <= chunk.offset ||
      typeof chunk.text !== "string" ||
      chunk.text.length !== chunk.end - chunk.offset
    )
      continue;
    const key = `${chunk.url}#${chunk.hash}`;
    const doc = documents.get(key) ?? { url: chunk.url, hash: chunk.hash, total: chunk.total, ranges: [] };
    if (doc.total !== chunk.total) continue;
    doc.ranges.push([chunk.offset, chunk.end]);
    documents.set(key, doc);
  }
  return [...documents.values()].map((doc) => {
    let covered = 0;
    for (const [start, end] of doc.ranges.sort((a, b) => a[0] - b[0])) {
      if (start > covered) break;
      covered = Math.max(covered, end);
    }
    return { url: doc.url, hash: doc.hash, total: doc.total, covered, complete: covered === doc.total };
  });
}

export function readingCompletion(
  goal: string,
  actions: Pick<Action, "request" | "outcome" | "result">[],
  summary: string,
): string | null {
  const required = requiredArticles(goal);
  if (!required) return null;
  const read = new Set(
    readingProgress(actions)
      .filter((d) => d.complete && summary.includes(d.url))
      .map((d) => d.url),
  );
  return read.size >= required
    ? null
    : `Reading incomplete: need ${required} distinct articles fully delivered by read_page and cited in the summary; currently ${read.size}. Continue reading each nextOffset, then finish.`;
}
