import { mergePreview, type PreviewMessage, parsePreview } from "@pba/contracts/preview";
import type { Action, ConversationView } from "@pba/contracts/workbench";
import { Fragment, useEffect, useState } from "react";
import { Icon } from "../ui.tsx";
import { ActionTimeline } from "./activity.tsx";
import { buildRunActivity } from "./activity-model.ts";
import { MarkdownContent } from "./markdown.tsx";
import { type InlineToken, parseMarkdown, safeHref } from "./markdown-parser.ts";
import { replyTimeline } from "./streaming-model.ts";

const MARKDOWN_TABLE_RE = /\|.+\|\s*\n\s*\|[\s:|-]+\|/m;

interface VerifiedSource {
  host: string;
  href: string;
}

function shouldOfferMarkdownExport(text: string, hasTable: boolean): boolean {
  const trimmed = text.trim();
  return hasTable || trimmed.length >= 80 || MARKDOWN_TABLE_RE.test(trimmed);
}

function formatExportTimestamp(date = new Date()): string {
  return date.toISOString().replace("T", "_").replace(/[:.]/g, "-").slice(0, 19);
}

function inlineTokensToText(tokens: InlineToken[]): string {
  return tokens
    .map((token) => {
      if (token.type === "text" || token.type === "code") return token.value;
      if (token.type === "link") return token.label;
      return inlineTokensToText(token.children);
    })
    .join("");
}

function escapeCsvCell(raw: string): string {
  const value = raw.replace(/\r\n?/g, "\n").trim();
  if (/[",\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

function extractFirstTableCsv(markdown: string): string | null {
  const blocks = parseMarkdown(markdown);
  const table = blocks.find(
    (block) => block.type === "table" && block.headers.length > 0 && block.rows.length > 0,
  );
  if (table?.type !== "table") return null;
  const headerRow = table.headers.map((cell) => escapeCsvCell(inlineTokensToText(cell))).join(",");
  const dataRows = table.rows.map((row) =>
    row.map((cell) => escapeCsvCell(inlineTokensToText(cell))).join(","),
  );
  return `\uFEFF${[headerRow, ...dataRows].join("\r\n")}`;
}

function extractReadChunkUrl(result: string | null): string | null {
  if (!result?.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(result) as { kind?: string; url?: string };
    if (parsed.kind === "article_chunk" && typeof parsed.url === "string") return parsed.url;
  } catch {
    /* Not structured article chunk JSON. */
  }
  return null;
}

function collectVerifiedSources(actions: Action[], runId: string): VerifiedSource[] {
  if (!runId) return [];
  const byHost = new Map<string, VerifiedSource>();
  for (const action of actions) {
    if (action.runId !== runId || action.parentId || action.outcome !== "succeeded") continue;
    let rawUrl: string | null | undefined;
    if (action.request.type === "navigate") {
      rawUrl = action.request.url;
    } else if (action.request.type === "read_page") {
      rawUrl = extractReadChunkUrl(action.result) ?? action.request.url ?? action.binding?.url;
    } else {
      continue;
    }
    if (!rawUrl) continue;
    const href = safeHref(rawUrl);
    if (!href) continue;
    try {
      const host = new URL(href).hostname.replace(/^www\./, "");
      if (!host) continue;
      // Keep up to 5 distinct verified hosts; later read_page/navigate on same host refines the link.
      if (!byHost.has(host) && byHost.size >= 5) continue;
      byHost.set(host, { host, href });
    } catch {
      /* Ignore malformed URLs. */
    }
  }
  return [...byHost.values()];
}

function triggerBlobDownload(content: string, mimeType: string, filename: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function StreamingReply({ view }: { view: ConversationView }) {
  const [previews, setPreviews] = useState<PreviewMessage[]>([]);
  const [offline, setOffline] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [exportedKey, setExportedKey] = useState("");
  const [exportedCsvKey, setExportedCsvKey] = useState("");
  const id = view.conversation.id;
  useEffect(() => {
    setPreviews([]);
    const stream = new EventSource(`/workbench-api/conversations/${id}/stream`);
    // Reconnect replays identified snapshots; never erase text already shown.
    stream.addEventListener("reset", () => setOffline(false));
    stream.addEventListener("preview", (event: MessageEvent<string>) => {
      try {
        const value = parsePreview(JSON.parse(event.data));
        setPreviews((old) => mergePreview(old, value));
        setOffline(false);
      } catch {
        /* Ignore malformed transient display data. */
      }
    });
    stream.onerror = () => setOffline(true);
    return () => stream.close();
  }, [id]);

  async function copyMarkdown(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((old) => (old === key ? "" : old)), 1600);
    } catch {
      /* Clipboard may be unavailable in headless environments. */
    }
  }

  function exportMarkdown(key: string, text: string) {
    try {
      triggerBlobDownload(
        text,
        "text/markdown;charset=utf-8",
        `browse-agent-reply-${formatExportTimestamp()}.md`,
      );
      setExportedKey(key);
      window.setTimeout(() => setExportedKey((old) => (old === key ? "" : old)), 1600);
    } catch {
      /* Ignore download failures in restricted environments. */
    }
  }

  function exportTableCsv(key: string, csv: string) {
    try {
      triggerBlobDownload(csv, "text/csv;charset=utf-8", `browse-agent-table-${formatExportTimestamp()}.csv`);
      setExportedCsvKey(key);
      window.setTimeout(() => setExportedCsvKey((old) => (old === key ? "" : old)), 1600);
    } catch {
      /* Ignore download failures in restricted environments. */
    }
  }

  const bubbles = replyTimeline(view, previews, offline);
  const shownActivity = new Set<string>();
  const run = view.runs.find((item) => item.status === "running");
  const liveSteps = run ? buildRunActivity(view.actions, run.id) : [];
  const latestLive = liveSteps.at(-1);

  return (
    <>
      {bubbles.map((bubble, index) => {
        const nextBubble = bubbles[index + 1];
        const runRecord = view.runs.find((item) => item.id === bubble.runId);
        // Place the run's browser activity right after its user message(s), before its assistant reply.
        const showActivityAfterUser =
          bubble.role === "user" &&
          !shownActivity.has(bubble.runId) &&
          (!nextBubble || nextBubble.runId !== bubble.runId || nextBubble.role === "assistant") &&
          Boolean(runRecord);
        if (showActivityAfterUser) shownActivity.add(bubble.runId);

        const isCompletedAssistant =
          bubble.role === "assistant" && !bubble.temporary && Boolean(bubble.text.trim());
        const tableCsv = isCompletedAssistant ? extractFirstTableCsv(bubble.text) : null;
        const verifiedSources = isCompletedAssistant
          ? collectVerifiedSources(view.actions, bubble.runId)
          : [];

        return (
          <Fragment key={bubble.key}>
            <article
              data-role={bubble.role}
              data-run-id={bubble.runId}
              data-streaming={bubble.temporary ? "true" : undefined}
              data-message-id={bubble.key}
            >
              <div className="wb-bubble-meta">
                <small>{bubble.label}</small>
                {isCompletedAssistant && (
                  <div className="wb-bubble-actions">
                    {tableCsv && (
                      <button
                        type="button"
                        className="wb-bubble-export wb-bubble-export-csv"
                        aria-label="导出表格为 CSV 文件"
                        onClick={() => exportTableCsv(bubble.key, tableCsv)}
                      >
                        <Icon name="download" className="wb-bubble-export-icon" />
                        <span>{exportedCsvKey === bubble.key ? "已导出" : "导出 CSV"}</span>
                      </button>
                    )}
                    {shouldOfferMarkdownExport(bubble.text, Boolean(tableCsv)) && (
                      <button
                        type="button"
                        className="wb-bubble-export"
                        aria-label="导出为 Markdown 文件"
                        onClick={() => exportMarkdown(bubble.key, bubble.text)}
                      >
                        <Icon name="download" className="wb-bubble-export-icon" />
                        <span>{exportedKey === bubble.key ? "已导出" : "导出 .md"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="wb-bubble-copy"
                      aria-label="复制回复内容"
                      onClick={() => void copyMarkdown(bubble.key, bubble.text)}
                    >
                      {copiedKey === bubble.key ? "已复制" : "复制"}
                    </button>
                  </div>
                )}
              </div>
              {bubble.role === "assistant" ? (
                <MarkdownContent text={bubble.text} />
              ) : (
                <p className="wb-user-text">{bubble.text}</p>
              )}
              {verifiedSources.length > 0 && (
                <nav className="wb-bubble-sources" aria-label="来源核验">
                  <span className="wb-bubble-sources-label">
                    <Icon name="check" className="wb-bubble-sources-icon" />
                    来源核验
                  </span>
                  <ul className="wb-bubble-sources-list">
                    {verifiedSources.map((source) => (
                      <li key={source.href}>
                        <a
                          className="wb-bubble-source-chip"
                          href={source.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={source.href}
                        >
                          {source.host}
                        </a>
                      </li>
                    ))}
                  </ul>
                </nav>
              )}
            </article>
            {showActivityAfterUser && runRecord && (
              <ActionTimeline
                actions={view.actions}
                runId={runRecord.id}
                runStatus={runRecord.status}
                modelRecovery={runRecord.modelRecovery}
              />
            )}
          </Fragment>
        );
      })}
      {run && !previews.some((p) => p.runId === run.id && p.epoch === run.epoch) && (
        <div className="wb-thinking-indicator" role="status">
          <span className="wb-thinking-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>
            {offline
              ? "实时连接恢复中…"
              : latestLive?.status === "running"
                ? `正在执行：${latestLive.label}…`
                : liveSteps.length > 0
                  ? `已完成 ${liveSteps.length} 步浏览，正在分析页面并决定下一步…`
                  : "正在观察网页并规划下一步…"}
          </span>
        </div>
      )}
    </>
  );
}
