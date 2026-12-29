import { mergePreview, type PreviewMessage, parsePreview } from "@pba/contracts/preview";
import type { Action, ConversationView, PendingInputQuestion } from "@pba/contracts/workbench";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../ui.tsx";
import { InlineToolStep, LiveToolTicker } from "./activity.tsx";
import { buildRunActivity, visitedHosts } from "./activity-model.ts";
import { MarkdownContent } from "./markdown.tsx";
import { type InlineToken, parseMarkdown, safeHref } from "./markdown-parser.ts";
import {
  InlineLoginCard,
  useVerifiedLogins,
  VerifiedLoginCard,
  type WorkbenchCommandFn,
  type WorkbenchUuid,
} from "./permissions.tsx";
import {
  classifyStageNarrations,
  interleaveRunBlocks,
  isRunActiveStatus,
  partitionRunActionsBySegment,
  replyTimeline,
  segmentReplyTurns,
  shouldCollapseRunProcess,
  stripMilestonePrefix,
  summarizeLiveToolState,
  type TurnSegment,
} from "./streaming-model.ts";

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

export interface StreamingReplyProps {
  view: ConversationView;
  command?: WorkbenchCommandFn;
  inlineHandoff?: boolean;
  onQuickReply?: (answer: string) => void | Promise<void>;
  replyBusy?: boolean;
}

function InlineClarificationCard({
  question,
  busy,
  onSubmit,
}: {
  question: PendingInputQuestion;
  busy: boolean;
  onSubmit: (answer: string) => void | Promise<void>;
}) {
  const options = question.options ?? [];
  const multiSelect = question.multiSelect === true;
  const [selected, setSelected] = useState<string[]>([]);
  const [customText, setCustomText] = useState("");
  const [showCustom, setShowCustom] = useState(options.length === 0);

  function toggleOption(option: string) {
    setSelected((old) => (old.includes(option) ? old.filter((item) => item !== option) : [...old, option]));
  }

  function submitMulti() {
    const parts = [...selected];
    if (customText.trim()) parts.push(customText.trim());
    if (!parts.length || busy) return;
    void onSubmit(parts.join("、"));
    setSelected([]);
    setCustomText("");
  }

  function submitCustom() {
    if (!customText.trim() || busy) return;
    void onSubmit(customText.trim());
    setCustomText("");
  }

  return (
    <section
      className="wb-clarification-card"
      aria-label="需要你确认或补充"
      data-clarification-mode={multiSelect ? "multi" : "single"}
    >
      <div className="wb-clarification-head">
        <span className="wb-clarification-badge">{multiSelect ? "可多选" : "快捷选择"}</span>
        <span className="wb-clarification-note">点击选项即可直接回复并继续执行</span>
      </div>
      {options.length > 0 && (
        <div className="wb-clarification-options" role={multiSelect ? "group" : undefined}>
          {options.map((option) => {
            const checked = selected.includes(option);
            return (
              <button
                key={option}
                type="button"
                className="wb-clarification-option"
                data-selected={checked ? "true" : undefined}
                aria-pressed={multiSelect ? checked : undefined}
                disabled={busy}
                onClick={() => {
                  if (multiSelect) toggleOption(option);
                  else void onSubmit(option);
                }}
              >
                {multiSelect && (
                  <span className="wb-clarification-check" aria-hidden="true">
                    {checked ? "✓" : ""}
                  </span>
                )}
                <span>{option}</span>
              </button>
            );
          })}
          {!showCustom && (
            <button
              type="button"
              className="wb-clarification-option wb-clarification-option-other"
              disabled={busy}
              onClick={() => setShowCustom(true)}
            >
              其他 / 自定义输入…
            </button>
          )}
        </div>
      )}
      {showCustom && (
        <div className="wb-clarification-custom">
          <input
            type="text"
            aria-label="自定义补充回复"
            placeholder="输入你的补充说明（非敏感信息）…"
            value={customText}
            disabled={busy}
            onChange={(event) => setCustomText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (multiSelect) submitMulti();
              else submitCustom();
            }}
          />
          {!multiSelect && (
            <button
              type="button"
              className="wb-btn-primary"
              disabled={busy || !customText.trim()}
              onClick={submitCustom}
            >
              回复并继续
            </button>
          )}
        </div>
      )}
      {multiSelect && (
        <div className="wb-clarification-actions">
          <button
            type="button"
            className="wb-btn-primary"
            disabled={busy || (selected.length === 0 && !customText.trim())}
            onClick={submitMulti}
          >
            确认并继续{selected.length > 0 ? `（已选 ${selected.length} 项）` : ""}
          </button>
        </div>
      )}
    </section>
  );
}

export function StreamingReply({
  view,
  command,
  inlineHandoff,
  onQuickReply,
  replyBusy = false,
}: StreamingReplyProps) {
  const [previews, setPreviews] = useState<PreviewMessage[]>([]);
  const [offline, setOffline] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");
  const [exportedKey, setExportedKey] = useState("");
  const [exportedCsvKey, setExportedCsvKey] = useState("");
  const [resumeBusy, setResumeBusy] = useState(false);
  const [resumeError, setResumeError] = useState("");
  const id = view.conversation.id;
  const workspaceId = view.conversation.workspaceId;
  const actionsRef = useRef(view.actions);
  actionsRef.current = view.actions;
  const previewStepOffsetRef = useRef(new Map<string, number>());
  const replayUntilRef = useRef(0);
  const resumeCommandIdsRef = useRef(new Map<string, WorkbenchUuid>());
  const conversationVerifiedLogins = useVerifiedLogins(id);
  const renderInlineHandoff = Boolean(command && (inlineHandoff ?? true));

  const resumeRun = useCallback(
    async (runId: string) => {
      if (!command) return;
      const key = `${runId}:${view.lease.epoch}`;
      const commandId = resumeCommandIdsRef.current.get(key) ?? crypto.randomUUID();
      resumeCommandIdsRef.current.set(key, commandId);
      setResumeBusy(true);
      setResumeError("");
      try {
        await command(`/runs/${runId}/commands`, view.conversation.id, {
          type: "resume",
          commandId,
          expectedVersion: view.conversation.version,
        });
        resumeCommandIdsRef.current.delete(key);
      } catch (error) {
        setResumeError(String(error));
      } finally {
        setResumeBusy(false);
      }
    },
    [command, view.conversation.id, view.conversation.version, view.lease.epoch],
  );

  useEffect(() => {
    setPreviews([]);
    setResumeError("");
    previewStepOffsetRef.current.clear();
    replayUntilRef.current = Date.now() + 250;
    const streamQuery = workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : "";
    const stream = new EventSource(
      `/workbench-api/conversations/${encodeURIComponent(id)}/stream${streamQuery}`,
    );
    // Reconnect replays identified snapshots; never erase text already shown.
    stream.addEventListener("reset", () => {
      setOffline(false);
      replayUntilRef.current = Date.now() + 250;
    });
    stream.addEventListener("preview", (event: MessageEvent<string>) => {
      try {
        const value = parsePreview(JSON.parse(event.data));
        const previewKey = `${value.runId}/${value.epoch}/${value.messageId}`;
        if (value.kind === "text" && !previewStepOffsetRef.current.has(previewKey)) {
          const isInitialReplay = value.state === "ended" && Date.now() <= replayUntilRef.current;
          if (!isInitialReplay) {
            previewStepOffsetRef.current.set(
              previewKey,
              buildRunActivity(actionsRef.current, value.runId).length,
            );
          }
        }
        setPreviews((old) => mergePreview(old, value));
        setOffline(false);
      } catch {
        /* Ignore malformed transient display data. */
      }
    });
    stream.onerror = () => setOffline(true);
    return () => stream.close();
  }, [id, workspaceId]);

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
  const segments = segmentReplyTurns(bubbles);

  // Partition actions per run across user turn segments using `action.instructionSequence`
  // so every clarification/follow-up reply renders a brand-new Agent block below it.
  const segmentsByRun = new Map<string, { segment: TurnSegment; index: number }[]>();
  segments.forEach((segment, index) => {
    const list = segmentsByRun.get(segment.runId) ?? [];
    list.push({ segment, index });
    segmentsByRun.set(segment.runId, list);
  });
  const segmentActionsByIndex = new Map<number, Action[]>();
  for (const [runId, entries] of segmentsByRun) {
    const partitioned = partitionRunActionsBySegment(
      view.actions,
      runId,
      entries.map((entry) => entry.segment.userSequence),
    );
    entries.forEach((entry, localIdx) => {
      segmentActionsByIndex.set(entry.index, partitioned.get(localIdx) ?? []);
    });
  }

  function renderAssistantSegment(segment: TurnSegment, segmentIndex: number) {
    const { runId } = segment;
    const runRecord = view.runs.find((item) => item.id === runId);
    const segmentAssistants = segment.assistantBubbles;
    const segmentActions = segmentActionsByIndex.get(segmentIndex) ?? [];
    const steps = buildRunActivity(segmentActions, runId);
    const isRunLive =
      segment.isLatestForRun &&
      (runRecord?.status === "running" ||
        runRecord?.status === "interrupting" ||
        runRecord?.status === "queued");
    const isSegmentActive = segment.isLatestForRun && isRunActiveStatus(runRecord?.status);
    const recovering = Boolean(isRunLive && runRecord?.modelRecovery?.retryAt);
    const showInlineLoginForRun = Boolean(
      segment.isLatestForRun &&
        renderInlineHandoff &&
        runRecord?.status === "suspended" &&
        runRecord.reason === "handoff",
    );
    const showClarificationCard = Boolean(
      segment.isLatestForRun &&
        onQuickReply &&
        runRecord?.status === "suspended" &&
        runRecord.reason === "input",
    );
    const activeHandoffPrefix = showInlineLoginForRun ? `${runId}:${view.lease.epoch}:` : "";
    const runVerifiedLogins = segment.isLatestForRun
      ? conversationVerifiedLogins.filter(
          (item) =>
            item.runId === runId && (!activeHandoffPrefix || !item.id.startsWith(activeHandoffPrefix)),
        )
      : [];

    if (
      segmentAssistants.length === 0 &&
      steps.length === 0 &&
      runVerifiedLogins.length === 0 &&
      !isSegmentActive &&
      !showInlineLoginForRun &&
      !showClarificationCard
    ) {
      return null;
    }

    // Separate intermediate narration previews (`kind === "text"`) from final/persisted replies.
    const narrationBubbles = segmentAssistants.filter((b) => b.kind === "text");
    const replyBubbles = segmentAssistants.filter((b) => b.kind !== "text");
    const primaryReply = replyBubbles.at(-1);
    const fallbackTerminalSummary =
      segment.isLatestForRun && !isSegmentActive && replyBubbles.length === 0 && runRecord?.summary.trim()
        ? runRecord.summary.trim()
        : "";
    const hasFinalReply = replyBubbles.length > 0 || Boolean(fallbackTerminalSummary);
    const isCompletedReply = Boolean(primaryReply && !primaryReply.temporary && primaryReply.text.trim());

    const { milestones: stageResults, latestRoutineNote } = classifyStageNarrations(
      narrationBubbles,
      isRunLive,
    );
    const liveToolSummary = summarizeLiveToolState({
      steps,
      ...(runRecord?.status ? { runStatus: runRecord.status } : {}),
      runReason: runRecord?.reason ?? null,
      recovering,
      ...(runRecord?.modelRecovery?.consecutive !== undefined
        ? { recoveryAttempt: runRecord.modelRecovery.consecutive }
        : {}),
      offline,
      generatingFinal: Boolean(primaryReply?.temporary),
      liveNote: latestRoutineNote,
    });

    const blocks = interleaveRunBlocks(
      narrationBubbles.map((b) => {
        const offset = previewStepOffsetRef.current.get(b.key);
        return {
          key: b.key,
          text: stripMilestonePrefix(b.text),
          streaming: Boolean(isRunLive && (b.streamState ? b.streamState === "streaming" : b.temporary)),
          ...(offset !== undefined ? { afterStepCount: offset } : {}),
        };
      }),
      steps,
      runVerifiedLogins,
    );

    const hosts = visitedHosts(steps);
    const anyStreaming = isRunLive || segmentAssistants.some((b) => b.temporary);

    const exportText = replyBubbles.map((b) => b.text).join("\n\n") || fallbackTerminalSummary;
    const tableCsv = isCompletedReply ? extractFirstTableCsv(exportText) : null;
    const verifiedSources = isCompletedReply ? collectVerifiedSources(segmentActions, runId) : [];
    const bubbleKey = primaryReply?.key ?? `run-turn:${segment.key}`;
    const clarificationQuestion: PendingInputQuestion | null = showClarificationCard
      ? (runRecord?.pendingInput ?? { prompt: primaryReply?.text ?? "" })
      : null;

    const statusLabel =
      segment.isLatestForRun && runRecord?.status === "suspended"
        ? runRecord.reason === "handoff"
          ? "等待登录 / 人工验证"
          : runRecord.reason === "approval"
            ? "等待操作审批"
            : runRecord.reason === "input"
              ? "需要你的确认"
              : "已暂停"
        : "";

    const collapseCompletedProcess = shouldCollapseRunProcess({
      isActive: isSegmentActive,
      hasProcessBlocks: blocks.length > 0,
      hasFinalReply,
    });

    const showLiveToolTicker = !collapseCompletedProcess && (isSegmentActive || steps.length > 0);
    const hasActiveFlowItems =
      stageResults.length > 0 || runVerifiedLogins.length > 0 || showLiveToolTicker || showInlineLoginForRun;

    const collapsedProcessBody =
      blocks.length > 0 ? (
        <div className="wb-stream-flow" data-activity-run={runId}>
          {blocks.map((block) =>
            block.kind === "narration" ? (
              <div key={block.key} className="wb-stream-narration">
                <MarkdownContent text={block.text} />
              </div>
            ) : block.kind === "login" ? (
              <VerifiedLoginCard key={block.key} record={block.record} />
            ) : (
              <InlineToolStep
                key={block.key}
                step={block.step}
                index={block.index}
                live={false}
                isLatest={false}
              />
            ),
          )}
        </div>
      ) : null;

    const activeProcessFlow = hasActiveFlowItems ? (
      <div
        className="wb-stream-flow"
        data-activity-run={runId}
        data-active={isSegmentActive ? "true" : undefined}
      >
        {stageResults.length > 0 && (
          <ol className="wb-stage-list" aria-label="阶段结果">
            {stageResults.map((stage) => (
              <li
                key={stage.key}
                className="wb-stage-item"
                data-stage-state={stage.streaming ? "streaming" : "done"}
                data-stage-round={stage.round}
              >
                <span className="wb-stage-marker" aria-hidden="true">
                  {stage.streaming ? (
                    <i className="wb-stage-dot-live" />
                  ) : (
                    <Icon name="check" className="wb-stage-check-icon" />
                  )}
                </span>
                <div className="wb-stage-content">
                  <MarkdownContent text={stage.text} />
                </div>
              </li>
            ))}
          </ol>
        )}
        {runVerifiedLogins.map((record) => (
          <VerifiedLoginCard key={`verified-login:${record.id}`} record={record} />
        ))}
        {showLiveToolTicker && <LiveToolTicker summary={liveToolSummary} steps={steps} runId={runId} />}
        {showInlineLoginForRun && runRecord && (
          <div className="wb-inline-handoff-slot">
            {resumeError && (
              <p className="wb-alert-banner" role="alert">
                {resumeError}
              </p>
            )}
            <InlineLoginCard
              key={`${runRecord.id}:${view.lease.epoch}`}
              view={view}
              run={runRecord}
              busy={resumeBusy}
              inline
              onResume={() => resumeRun(runRecord.id)}
            />
          </div>
        )}
      </div>
    ) : null;

    return (
      <article
        key={`agent-turn:${segment.key}`}
        data-role="assistant"
        data-run-id={runId}
        data-streaming={anyStreaming ? "true" : undefined}
        data-message-id={bubbleKey}
      >
        {statusLabel && (
          <div className="wb-bubble-meta">
            <small className="wb-bubble-status">
              <i className="wb-bubble-status-dot" aria-hidden="true" />
              <span>{statusLabel}</span>
            </small>
          </div>
        )}

        {collapseCompletedProcess ? (
          <details className="wb-process-collapse" data-activity-run={runId}>
            <summary className="wb-process-summary">
              <span className="wb-activity-summary-main">
                <span className="wb-activity-title">
                  <Icon name="browser" />
                  <strong>
                    {steps.length > 0 ? `工具调用过程 · 共 ${steps.length} 步` : "执行过程"}
                    {hosts.length > 0 ? ` · ${hosts.length} 个站点` : ""}
                    {runVerifiedLogins.length > 0 ? " · 已完成登录验证" : ""}
                  </strong>
                </span>
                {hosts.length > 0 && (
                  <span className="wb-activity-summary-hosts">
                    {hosts.slice(0, 3).join(" · ")}
                    {hosts.length > 3 ? " 等" : ""}
                  </span>
                )}
              </span>
              <Icon name="chevron" className="wb-cost-chevron" />
            </summary>
            <div className="wb-process-body">{collapsedProcessBody}</div>
          </details>
        ) : (
          activeProcessFlow
        )}

        {hasFinalReply && (
          <div
            className={
              hasActiveFlowItems && !collapseCompletedProcess
                ? "wb-stream-final wb-stream-final-separated"
                : "wb-stream-final"
            }
          >
            {replyBubbles.length > 0 ? (
              replyBubbles.map((reply) => <MarkdownContent key={reply.key} text={reply.text} />)
            ) : (
              <MarkdownContent text={fallbackTerminalSummary} />
            )}
          </div>
        )}

        {clarificationQuestion && onQuickReply && (
          <InlineClarificationCard
            key={`${runId}:${view.lease.epoch}:${clarificationQuestion.prompt}`}
            question={clarificationQuestion}
            busy={replyBusy}
            onSubmit={onQuickReply}
          />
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

        {isCompletedReply && (
          <div className="wb-bubble-footer">
            <div className="wb-bubble-actions">
              {tableCsv && (
                <button
                  type="button"
                  className="wb-bubble-export wb-bubble-export-csv"
                  aria-label="导出表格为 CSV 文件"
                  onClick={() => exportTableCsv(bubbleKey, tableCsv)}
                >
                  <Icon name="download" className="wb-bubble-export-icon" />
                  <span>{exportedCsvKey === bubbleKey ? "已导出" : "导出 CSV"}</span>
                </button>
              )}
              {shouldOfferMarkdownExport(exportText, Boolean(tableCsv)) && (
                <button
                  type="button"
                  className="wb-bubble-export"
                  aria-label="导出为 Markdown 文件"
                  onClick={() => exportMarkdown(bubbleKey, exportText)}
                >
                  <Icon name="download" className="wb-bubble-export-icon" />
                  <span>{exportedKey === bubbleKey ? "已导出" : "导出 .md"}</span>
                </button>
              )}
              <button
                type="button"
                className="wb-bubble-copy"
                aria-label="复制回复内容"
                onClick={() => void copyMarkdown(bubbleKey, exportText)}
              >
                {copiedKey === bubbleKey ? "已复制" : "复制"}
              </button>
            </div>
          </div>
        )}
      </article>
    );
  }

  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={segment.key}>
          {segment.userBubble && (
            <article data-role="user" data-run-id={segment.runId} data-message-id={segment.userBubble.key}>
              <p className="wb-user-text">{segment.userBubble.text}</p>
            </article>
          )}
          {renderAssistantSegment(segment, index)}
        </Fragment>
      ))}
    </>
  );
}
