import type { CostSummary } from "@pba/contracts/workbench";
import { Icon } from "../ui.tsx";

const DEFAULT_BASE_MAX_REQUESTS = 60;
const DEFAULT_EXTEND_REQUESTS = 40;
const MIN_TOKENS_EXTENSION = 1_000_000;
const MAX_TOKENS_EXTENSION = 2_000_000;
const DEFAULT_CURRENCY_EXTENSION_MICROS = 1_000_000;

export type BudgetExhaustedDimension = "tokens" | "cost" | "requests" | "unknown";

export interface BudgetExtensionPlan {
  dimension: BudgetExhaustedDimension;
  exhausted: boolean;
  additionalMicros: number;
  additionalRequests: number;
  title: string;
  statusText: string;
  summaryLine: string | null;
  buttonLabel: string;
}

export function formatShortTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

export function computeBudgetExtensionPlan(
  cost: CostSummary | undefined,
  baseMaxRequests: number | null = DEFAULT_BASE_MAX_REQUESTS,
  latestNoticeText = "",
): BudgetExtensionPlan {
  const additionalRequests = DEFAULT_EXTEND_REQUESTS;
  if (!cost) {
    return {
      dimension: "unknown",
      exhausted: false,
      additionalMicros: MIN_TOKENS_EXTENSION,
      additionalRequests,
      title: "本轮额度已达上限，执行已暂停",
      statusText: "本轮额度不足，执行已暂停",
      summaryLine: null,
      buttonLabel: `追加额度并继续（+${additionalRequests} 次请求）`,
    };
  }

  const resolvedBaseRequests =
    baseMaxRequests !== null && baseMaxRequests > 0 ? baseMaxRequests : DEFAULT_BASE_MAX_REQUESTS;
  const usedMicros = cost.settledMicros + cost.reservedMicros + cost.unknownMicros;
  const avgPerRequest = cost.requests > 0 ? Math.round(usedMicros / cost.requests) : 0;
  const totalRequestCap = resolvedBaseRequests + (cost.additionalRequests ?? 0);
  const remainingRequests = Math.max(0, totalRequestCap - cost.requests);
  const requestCapReached =
    remainingRequests === 0 ||
    latestNoticeText.includes("请求次数") ||
    latestNoticeText.includes("最后一次模型请求");
  const requestStatsSuffix = `请求剩余 ${remainingRequests} / ${totalRequestCap} 次`;

  if (cost.currency === "TOKENS") {
    // Scale token extension so one click comfortably covers a full ~40-turn complex workflow.
    const scaledTokens =
      avgPerRequest > 0
        ? Math.ceil((avgPerRequest * additionalRequests) / 100_000) * 100_000
        : MIN_TOKENS_EXTENSION;
    const additionalMicros = Math.max(MIN_TOKENS_EXTENSION, Math.min(MAX_TOKENS_EXTENSION, scaledTokens));
    const tokensTight = cost.overrun || cost.availableMicros <= Math.max(50_000, avgPerRequest);
    const dimension: BudgetExhaustedDimension = requestCapReached && !tokensTight ? "requests" : "tokens";
    const tokenStepLabel = `+${formatShortTokens(additionalMicros)} Tokens`;
    return {
      dimension,
      exhausted: cost.overrun || remainingRequests === 0 || tokensTight,
      additionalMicros,
      additionalRequests,
      title: dimension === "tokens" ? "本轮 Token 额度不足，执行已暂停" : "本轮请求次数已达上限，执行已暂停",
      statusText:
        dimension === "tokens" ? "本轮 Token 额度不足，执行已暂停" : "本轮请求次数已达上限，执行已暂停",
      summaryLine: `Token 剩余 ${cost.availableMicros.toLocaleString()} / ${cost.limitMicros.toLocaleString()} · ${requestStatsSuffix}`,
      buttonLabel: `追加额度并继续（${tokenStepLabel} / +${additionalRequests} 次请求）`,
    };
  }

  const additionalMicros = DEFAULT_CURRENCY_EXTENSION_MICROS;
  const costTight = cost.overrun || cost.availableMicros <= Math.max(50_000, avgPerRequest);
  const dimension: BudgetExhaustedDimension = requestCapReached && !costTight ? "requests" : "cost";
  const amountStepLabel = `+${(additionalMicros / 1_000_000).toFixed(2)} ${cost.currency}`;
  return {
    dimension,
    exhausted: cost.overrun || remainingRequests === 0 || costTight,
    additionalMicros,
    additionalRequests,
    title: dimension === "cost" ? "本轮费用额度不足，执行已暂停" : "本轮请求次数已达上限，执行已暂停",
    statusText: dimension === "cost" ? "本轮费用额度不足，执行已暂停" : "本轮请求次数已达上限，执行已暂停",
    summaryLine: `剩余 ${(cost.availableMicros / 1_000_000).toFixed(4)} / ${(cost.limitMicros / 1_000_000).toFixed(4)} ${cost.currency} · ${requestStatsSuffix}`,
    buttonLabel: `追加额度并继续（${amountStepLabel} / +${additionalRequests} 次请求）`,
  };
}

const amount = (value: number, currency: string) =>
  currency === "TOKENS" ? `${value.toLocaleString()} Token` : (value / 1_000_000).toFixed(6);

export function CostCards({ costs }: { costs: CostSummary[] }) {
  return costs.map((cost) => {
    const used = cost.settledMicros + cost.reservedMicros + cost.unknownMicros;
    const pct = cost.limitMicros > 0 ? Math.min(100, Math.round((used / cost.limitMicros) * 100)) : 0;
    const tone = cost.overrun || pct >= 95 ? "danger" : pct >= 75 ? "amber" : "emerald";
    const cacheRead = cost.usage.cacheRead;
    const cacheDenominator = cost.usage.input + cacheRead;
    const hasCacheSavings = cacheRead > 0;
    const cacheHitPct =
      hasCacheSavings && cacheDenominator > 0 ? Math.round((cacheRead / cacheDenominator) * 100) : 0;
    return (
      <details key={cost.runId} className="wb-cost-card" data-cost-run={cost.runId}>
        <summary>
          <span className="wb-cost-summary-left">
            <Icon name="clock" />
            <span>
              {cost.currency === "TOKENS"
                ? "实际调用用量（单价未配置，金额待核实）"
                : cost.currency === "TEST"
                  ? "模拟计费（TEST，非实际费用）"
                  : `模型费用估算（${cost.currency}）`}{" "}
              · {cost.requests} 次请求
            </span>
          </span>
          <span className="wb-cost-summary-right">
            {hasCacheSavings && (
              <span
                className="wb-cost-cache-pill"
                title={`Prompt Cache 已复用 ${cacheRead.toLocaleString()} Token（命中率 ${cacheHitPct}%）`}
              >
                缓存命中 {cacheHitPct}%
              </span>
            )}
            <Icon name="chevron" className="wb-cost-chevron" />
          </span>
        </summary>
        <div className="wb-cost-body">
          <div className="wb-meter" aria-hidden="true">
            <div className="wb-meter-fill" data-tone={tone} style={{ width: `${pct}%` }} />
          </div>
          <div className="wb-cost-grid">
            <div className="wb-cost-stat">
              <span>已报告用量折算</span>
              <strong>{amount(cost.settledMicros, cost.currency)}</strong>
            </div>
            <div className="wb-cost-stat">
              <span>本轮剩余额度</span>
              <strong>
                {amount(cost.availableMicros, cost.currency)} / {amount(cost.limitMicros, cost.currency)}{" "}
                {cost.currency === "TOKENS" ? "" : cost.currency}
              </strong>
            </div>
            <div className="wb-cost-stat">
              <span>调用中预留</span>
              <strong>{amount(cost.reservedMicros, cost.currency)}</strong>
            </div>
            <div className="wb-cost-stat">
              <span>未返回用量的预留</span>
              <strong>{amount(cost.unknownMicros, cost.currency)}</strong>
            </div>
            {hasCacheSavings && (
              <div className="wb-cost-stat wb-cost-stat-cache" data-cache-hit-rate={cacheHitPct}>
                <div className="wb-cost-cache-head">
                  <span>Prompt Cache 命中率</span>
                  <span className="wb-cost-cache-tokens">已缓存 {cacheRead.toLocaleString()} Token</span>
                </div>
                <div className="wb-cost-cache-row">
                  <strong>{cacheHitPct}%</strong>
                  <div className="wb-cost-cache-bar" aria-hidden="true">
                    <div className="wb-cost-cache-bar-fill" style={{ width: `${cacheHitPct}%` }} />
                  </div>
                </div>
              </div>
            )}
          </div>
          <p>
            已报告 Token：输入 {cost.usage.input.toLocaleString()} · 输出 {cost.usage.output.toLocaleString()}{" "}
            · 缓存读取 {cost.usage.cacheRead.toLocaleString()} · 缓存写入{" "}
            {cost.usage.cacheWrite.toLocaleString()}
          </p>
          {cost.unknownRequests > 0 && (
            <p className="wb-status-note" role="status">
              {cost.unknownRequests} 次请求未收到有效用量，继续保留预估额度；这不代表已经实际扣费。
            </p>
          )}
          {cost.overrun && (
            <p className="wb-status-note" role="status">
              已报告用量超过本轮额度，后续模型请求已阻止。
            </p>
          )}
          <small>
            {cost.currency === "TOKENS"
              ? "此处仅记录 Token 额度，不是金额，也不代表免费。费用以服务商账单为准。"
              : "按本次请求记录的配置单价估算；不代表 API 账户余额或服务商最终账单。"}
          </small>
        </div>
      </details>
    );
  });
}
