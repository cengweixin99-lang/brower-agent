import type { CostSummary } from "@pba/contracts/workbench";
import { Icon } from "../ui.tsx";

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
