import type { Action, Run } from "@pba/contracts/workbench";
import { useState } from "react";
import { Icon } from "../ui.tsx";
import { type ActivityStatus, type ActivityStep, buildRunActivity, visitedHosts } from "./activity-model.ts";
import type { LiveToolSummary } from "./streaming-model.ts";

const STATUS_LABEL: Record<ActivityStatus, string> = {
  running: "执行中",
  done: "完成",
  approval: "待审批",
  unknown: "待核实",
  failed: "未生效",
};

function safeUrl(raw?: string): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function InlineToolStep({
  step,
  index,
  live = false,
  isLatest = false,
}: {
  step: ActivityStep;
  index: number;
  live?: boolean;
  isLatest?: boolean;
}) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const href = safeUrl(step.url);
  const targetText = step.detail || (href ? href : "");
  const showDistinctArgs = Boolean(step.args && step.args !== targetText && step.args !== href);
  const receiptText = step.receipt ?? (step.status === "running" ? "正在执行并等待页面回执…" : undefined);
  const hasDetail = Boolean(href || targetText || step.args || receiptText);
  const autoOpen = Boolean(
    live &&
      hasDetail &&
      (isLatest || step.status === "running" || step.status === "approval" || step.status === "failed"),
  );
  const isOpen = hasDetail ? (manualOpen !== null ? manualOpen : autoOpen) : false;

  return (
    <details
      className="wb-inline-tool"
      data-step-status={step.status}
      data-tool-name={step.tool}
      data-live-expanded={autoOpen ? "true" : undefined}
      open={isOpen}
      onToggle={(event) => {
        if (!hasDetail) return;
        const nextOpen = event.currentTarget.open;
        if (nextOpen !== isOpen) {
          setManualOpen(nextOpen);
        }
      }}
    >
      <summary className="wb-inline-tool-summary">
        <span className="wb-activity-index" aria-hidden="true">
          {index}
        </span>
        <i className="wb-activity-dot" aria-hidden="true" />
        <span className="wb-activity-label" title={step.label}>
          {step.label}
          {step.chunks > 1 ? `（${step.chunks} 段）` : ""}
        </span>
        <span className="wb-tool-badge" title={`工具：${step.tool}`}>
          {step.tool}
        </span>
        {step.permissionLevel && (
          <span className="wb-tool-perm" data-level={step.permissionLevel}>
            {step.permissionLevel}
          </span>
        )}
        <span className="wb-activity-state">{STATUS_LABEL[step.status]}</span>
        {hasDetail && <Icon name="chevron" className="wb-inline-tool-chevron" />}
      </summary>
      {hasDetail && (
        <div className="wb-inline-tool-body">
          {(href || targetText || (!showDistinctArgs && step.args)) && (
            <div className="wb-inline-tool-kv">
              <span className="wb-inline-tool-k">目标</span>
              {href ? (
                <a
                  className="wb-activity-detail wb-activity-link"
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={href}
                >
                  {targetText || step.args || href}
                </a>
              ) : (
                <span className="wb-activity-detail" title={targetText || step.args}>
                  {targetText || step.args}
                </span>
              )}
            </div>
          )}
          {showDistinctArgs && step.args && (
            <div className="wb-inline-tool-kv">
              <span className="wb-inline-tool-k">参数</span>
              <span className="wb-inline-tool-v wb-inline-tool-args" title={step.args}>
                {step.args}
              </span>
            </div>
          )}
          {receiptText && (
            <div className="wb-inline-tool-kv">
              <span className="wb-inline-tool-k">回执</span>
              <span className="wb-inline-tool-v" title={receiptText}>
                {receiptText}
              </span>
            </div>
          )}
        </div>
      )}
    </details>
  );
}

export function LiveToolTicker({
  summary,
  steps,
  runId,
}: {
  summary: LiveToolSummary;
  steps: ActivityStep[];
  runId: string;
}) {
  const row = (
    <>
      <span className="wb-live-tool-main" role="status" aria-live="polite">
        {summary.animated ? (
          <span className="wb-tool-spinner" aria-hidden="true" />
        ) : (
          <i className="wb-live-tool-dot" aria-hidden="true" />
        )}
        <span key={summary.activeKey} className="wb-live-tool-text" title={summary.headline}>
          {summary.headline}
        </span>
      </span>
      <span className="wb-live-tool-meta">
        {summary.toolName && (
          <span className="wb-tool-badge" title={`工具：${summary.toolName}`}>
            {summary.toolName}
          </span>
        )}
        {summary.counter && <span className="wb-live-tool-count">{summary.counter}</span>}
        {steps.length > 0 && <Icon name="chevron" className="wb-live-tool-chevron" />}
      </span>
    </>
  );

  if (steps.length === 0) {
    return (
      <div
        className="wb-live-tool-bar"
        data-activity-run={runId}
        data-tool-tone={summary.tone}
        data-calling={summary.animated ? "true" : undefined}
      >
        <div className="wb-live-tool-row">{row}</div>
      </div>
    );
  }

  return (
    <details
      className="wb-live-tool-bar"
      data-activity-run={runId}
      data-tool-tone={summary.tone}
      data-calling={summary.animated ? "true" : undefined}
    >
      <summary className="wb-live-tool-row">{row}</summary>
      <div className="wb-live-tool-drawer">
        {steps.map((step, index) => (
          <InlineToolStep key={step.key} step={step} index={index + 1} live={false} isLatest={false} />
        ))}
      </div>
    </details>
  );
}

export function ActionTimeline({
  actions,
  runId,
  runStatus,
  modelRecovery,
  inline = false,
}: {
  actions: Action[];
  runId: string;
  runStatus: Run["status"];
  modelRecovery?: Run["modelRecovery"];
  inline?: boolean;
}) {
  const steps = buildRunActivity(actions, runId);
  const isLive = runStatus === "running" || runStatus === "interrupting" || runStatus === "queued";
  const recovering = Boolean(isLive && modelRecovery?.retryAt);
  if (steps.length === 0 && !isLive) return null;

  const doneCount = steps.filter((s) => s.status === "done").length;
  const hosts = visitedHosts(steps);
  const activeStep = steps.findLast((s) => s.status === "running") ?? steps.at(-1);

  const list =
    steps.length > 0 ? (
      <ol className="wb-activity-list">
        {steps.map((step, index) => {
          const href = safeUrl(step.url);
          const showMeta = Boolean(step.detail || step.args || step.receipt);
          return (
            <li key={step.key} className="wb-activity-step" data-step-status={step.status}>
              <div className="wb-activity-step-row">
                <span className="wb-activity-index" aria-hidden="true">
                  {index + 1}
                </span>
                <i className="wb-activity-dot" aria-hidden="true" />
                <span className="wb-activity-label" title={step.label}>
                  {step.label}
                  {step.chunks > 1 ? `（${step.chunks} 段）` : ""}
                </span>
                <span className="wb-tool-badge" title={`工具：browser_action.${step.tool}`}>
                  {step.tool}
                </span>
                {step.permissionLevel && (
                  <span className="wb-tool-perm" data-level={step.permissionLevel}>
                    {step.permissionLevel}
                  </span>
                )}
                <span className="wb-activity-state">{STATUS_LABEL[step.status]}</span>
              </div>
              {showMeta && (
                <div className="wb-activity-step-meta">
                  {href ? (
                    <a
                      className="wb-activity-detail wb-activity-link"
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={href}
                    >
                      {step.detail || step.args || href}
                    </a>
                  ) : (
                    (step.args || step.detail) && (
                      <span className="wb-activity-detail" title={step.args || step.detail}>
                        {step.args || step.detail}
                      </span>
                    )
                  )}
                  {step.receipt && (
                    <span className="wb-activity-receipt" title={step.receipt}>
                      {step.receipt}
                    </span>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    ) : (
      <p className="wb-activity-boot">
        {runStatus === "queued"
          ? "已进入执行队列，正在分配浏览器工作区…"
          : "正在观察网页并规划第一步工具调用…"}
      </p>
    );

  const sourcesBar = hosts.length > 0 && (
    <ul className="wb-activity-sources" aria-label="已查阅站点">
      {hosts.slice(0, 5).map((host) => (
        <li key={host} className="wb-activity-source-chip">
          {host}
        </li>
      ))}
      {hosts.length > 5 && <li className="wb-activity-source-chip">+{hosts.length - 5}</li>}
    </ul>
  );

  const summaryHeadline = isLive
    ? recovering
      ? `网络抖动，正在自动恢复（第 ${modelRecovery?.consecutive ?? 1}/2 次）…`
      : activeStep?.status === "running"
        ? `工具调用 · ${activeStep.label}`
        : steps.length > 0
          ? `工具调用 · 已完成 ${doneCount}/${steps.length} 步，正在分析页面…`
          : runStatus === "queued"
            ? "等待分配浏览器工作区…"
            : "正在观察网页并规划工具调用…"
    : `工具调用过程 · 共 ${steps.length} 步${hosts.length > 0 ? ` · ${hosts.length} 个站点` : ""}`;

  return (
    <details
      className={inline ? "wb-activity-card wb-tool-stream" : "wb-activity-card"}
      data-activity-run={runId}
      data-live={isLive ? "true" : undefined}
      data-recovering={recovering ? "true" : undefined}
    >
      <summary className="wb-activity-summary">
        <span className="wb-activity-summary-main">
          <span className="wb-activity-title">
            {isLive ? <i className="wb-activity-live-pulse" aria-hidden="true" /> : <Icon name="browser" />}
            <strong>{summaryHeadline}</strong>
          </span>
          {hosts.length > 0 && (
            <span className="wb-activity-summary-hosts">
              {hosts.slice(0, 3).join(" · ")}
              {hosts.length > 3 ? " 等" : ""}
            </span>
          )}
        </span>
        <span className="wb-activity-summary-right">
          {isLive && (
            <small className="wb-activity-count">
              {steps.length > 0 ? `${doneCount}/${steps.length} 步` : "准备中"}
            </small>
          )}
          <Icon name="chevron" className="wb-cost-chevron" />
        </span>
      </summary>
      <div className="wb-activity-body">
        {sourcesBar}
        {list}
      </div>
    </details>
  );
}
