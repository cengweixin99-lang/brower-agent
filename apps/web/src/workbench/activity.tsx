import type { Action, Run } from "@pba/contracts/workbench";
import { Icon } from "../ui.tsx";
import { type ActivityStatus, buildRunActivity, visitedHosts } from "./activity-model.ts";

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

export function ActionTimeline({
  actions,
  runId,
  runStatus,
  modelRecovery,
}: {
  actions: Action[];
  runId: string;
  runStatus: Run["status"];
  modelRecovery?: Run["modelRecovery"];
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
          return (
            <li key={step.key} className="wb-activity-step" data-step-status={step.status}>
              <span className="wb-activity-index" aria-hidden="true">
                {index + 1}
              </span>
              <i className="wb-activity-dot" aria-hidden="true" />
              <span className="wb-activity-label" title={step.label}>
                {step.label}
                {step.chunks > 1 ? `（${step.chunks} 段）` : ""}
              </span>
              {step.detail &&
                (href ? (
                  <a
                    className="wb-activity-detail wb-activity-link"
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={href}
                  >
                    {step.detail}
                  </a>
                ) : (
                  <span className="wb-activity-detail">{step.detail}</span>
                ))}
              <span className="wb-activity-state">{STATUS_LABEL[step.status]}</span>
            </li>
          );
        })}
      </ol>
    ) : (
      <p className="wb-activity-boot">
        {runStatus === "queued" ? "已进入执行队列，正在分配浏览器工作区…" : "正在观察网页并规划第一步操作…"}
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

  if (isLive) {
    return (
      <section
        className="wb-activity-card wb-activity-live"
        aria-label="实时执行步骤"
        data-activity-run={runId}
        data-recovering={recovering ? "true" : undefined}
      >
        <div className="wb-activity-head">
          <span className="wb-activity-title">
            <i className="wb-activity-live-pulse" aria-hidden="true" />
            <strong>
              {recovering
                ? `网络抖动，正在自动恢复（第 ${modelRecovery?.consecutive ?? 1}/2 次）…`
                : activeStep?.status === "running"
                  ? activeStep.label
                  : steps.length > 0
                    ? "正在分析页面并规划下一步"
                    : "正在启动浏览任务"}
            </strong>
          </span>
          <small className="wb-activity-count">
            {steps.length > 0 ? `${doneCount}/${steps.length} 步` : "准备中"}
          </small>
        </div>
        {sourcesBar}
        {list}
      </section>
    );
  }

  return (
    <details className="wb-activity-card" data-activity-run={runId}>
      <summary className="wb-activity-summary">
        <span className="wb-activity-summary-main">
          <span className="wb-activity-title">
            <Icon name="browser" />
            <span>
              浏览轨迹 · 共 {steps.length} 步{hosts.length > 0 ? ` · ${hosts.length} 个站点` : ""}
            </span>
          </span>
          {hosts.length > 0 && (
            <span className="wb-activity-summary-hosts">
              {hosts.slice(0, 3).join(" · ")}
              {hosts.length > 3 ? ` 等` : ""}
            </span>
          )}
        </span>
        <Icon name="chevron" className="wb-cost-chevron" />
      </summary>
      <div className="wb-activity-body">
        {sourcesBar}
        {list}
      </div>
    </details>
  );
}
