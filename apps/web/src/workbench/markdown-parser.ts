export type InlineToken =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong"; children: InlineToken[] }
  | { type: "em"; children: InlineToken[] }
  | { type: "link"; label: string; href: string };

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; children: InlineToken[] }
  | { type: "paragraph"; lines: InlineToken[][] }
  | { type: "code"; language: string; value: string }
  | { type: "blockquote"; lines: InlineToken[][] }
  | { type: "list"; ordered: boolean; items: InlineToken[][] }
  | { type: "table"; headers: InlineToken[][]; rows: InlineToken[][][] }
  | { type: "hr" };

export function safeHref(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
  } catch {
    // Reject relative, javascript:, data:, or malformed URLs in model output.
  }
  return null;
}

function trimTrailingPunctuation(url: string): { url: string; trailing: string } {
  let clean = url;
  let trailing = "";
  while (/[.,;:!?。，；：！？]$/.test(clean)) {
    trailing = `${clean.slice(-1)}${trailing}`;
    clean = clean.slice(0, -1);
  }
  while (clean.endsWith(")") && (clean.match(/\(/g)?.length ?? 0) < (clean.match(/\)/g)?.length ?? 0)) {
    trailing = `)${trailing}`;
    clean = clean.slice(0, -1);
  }
  return { url: clean, trailing };
}

export function parseInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let cursor = 0;
  const pattern =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)/g;

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index < cursor) continue;
    if (index > cursor) tokens.push({ type: "text", value: text.slice(cursor, index) });

    const [full, codeSpan, , linkLabel, linkTarget, , boldInner, , italicInner, bareUrl] = match;
    if (codeSpan) {
      tokens.push({ type: "code", value: codeSpan.slice(1, -1) });
    } else if (linkLabel && linkTarget) {
      const href = safeHref(linkTarget);
      if (href) tokens.push({ type: "link", label: linkLabel, href });
      else tokens.push({ type: "text", value: linkLabel });
    } else if (boldInner) {
      tokens.push({ type: "strong", children: parseInline(boldInner) });
    } else if (italicInner) {
      tokens.push({ type: "em", children: parseInline(italicInner) });
    } else if (bareUrl) {
      const { url, trailing } = trimTrailingPunctuation(bareUrl);
      const href = safeHref(url);
      if (href) tokens.push({ type: "link", label: url, href });
      else tokens.push({ type: "text", value: url });
      if (trailing) tokens.push({ type: "text", value: trailing });
    } else {
      tokens.push({ type: "text", value: full });
    }
    cursor = index + full.length;
  }

  if (cursor < text.length) tokens.push({ type: "text", value: text.slice(cursor) });
  return tokens;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function isListLine(line: string): { ordered: boolean; content: string } | null {
  const unordered = /^\s*[-*•]\s+(.*)$/.exec(line);
  if (unordered?.[1] !== undefined) return { ordered: false, content: unordered[1] };
  const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
  if (ordered?.[1] !== undefined) return { ordered: true, content: ordered[1] };
  return null;
}

function isBlockStarter(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  if (!line.trim()) return true;
  if (/^```/.test(line.trim())) return true;
  if (/^#{1,4}\s+/.test(line.trim())) return true;
  if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim())) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (isListLine(line)) return true;
  const next = lines[index + 1];
  if (line.includes("|") && next !== undefined && isTableSeparator(next)) return true;
  return false;
}

export function parseMarkdown(source: string): MarkdownBlock[] {
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const language = trimmed.slice(3).trim();
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        body.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", language, value: body.join("\n") });
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (heading?.[1] && heading[2] !== undefined) {
      const level = heading[1].length as 1 | 2 | 3 | 4;
      blocks.push({ type: "heading", level, children: parseInline(heading[2]) });
      i++;
      continue;
    }

    const next = lines[i + 1];
    if (raw.includes("|") && next !== undefined && isTableSeparator(next)) {
      const headers = splitTableRow(raw).map((cell) => parseInline(cell));
      const rows: InlineToken[][][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i] ?? "";
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        const cells = splitTableRow(rowLine);
        rows.push(headers.map((_, idx) => parseInline(cells[idx] ?? "")));
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    if (/^\s*>\s?/.test(raw)) {
      const quoteLines: InlineToken[][] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
        quoteLines.push(parseInline((lines[i] ?? "").replace(/^\s*>\s?/, "")));
        i++;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    const listStart = isListLine(raw);
    if (listStart) {
      const ordered = listStart.ordered;
      const items: InlineToken[][] = [];
      while (i < lines.length) {
        const item = isListLine(lines[i] ?? "");
        if (!item || item.ordered !== ordered) break;
        items.push(parseInline(item.content));
        i++;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    const paragraphLines: InlineToken[][] = [parseInline(raw)];
    i++;
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paragraphLines.push(parseInline(lines[i] ?? ""));
      i++;
    }
    blocks.push({ type: "paragraph", lines: paragraphLines });
  }

  return blocks;
}
