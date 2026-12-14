import type { Action } from "@pba/contracts/workbench";

export type ActivityStatus = "running" | "done" | "approval" | "unknown" | "failed";

export interface ActivityStep {
  key: string;
  label: string;
  detail: string;
  status: ActivityStatus;
  chunks: number;
  url?: string;
}

function hostOf(raw?: string | null): string {
  if (!raw) return "";
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function searchQueryOf(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (
      /bing\.com$|google\.com$/i.test(parsed.hostname) &&
      parsed.pathname === "/search" &&
      parsed.searchParams.get("q")
    ) {
      return parsed.searchParams.get("q")?.trim() ?? null;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return null;
}

function truncate(value: string, max = 46): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function parseReadChunk(result: string | null): { url?: string; title?: string; total?: number } | null {
  if (!result?.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(result) as { kind?: string; url?: string; title?: string; total?: number };
    if (parsed.kind === "article_chunk") {
      return {
        ...(parsed.url ? { url: parsed.url } : {}),
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(typeof parsed.total === "number" ? { total: parsed.total } : {}),
      };
    }
  } catch {
    // Not a structured article chunk.
  }
  return null;
}

function actionStatus(action: Action): ActivityStatus {
  if (action.phase === "awaiting_approval") return "approval";
  if (action.phase === "prepared" || action.phase === "ready" || action.phase === "dispatching") {
    return "running";
  }
  if (action.outcome === "succeeded") return "done";
  if (action.outcome === "unknown") return "unknown";
  return "failed";
}

function describeAction(action: Action): Omit<ActivityStep, "key" | "chunks"> {
  const status = actionStatus(action);
  const req = action.request;
  const targetLabel = action.binding?.label ? truncate(action.binding.label, 34) : "";

  switch (req.type) {
    case "navigate": {
      const q = searchQueryOf(req.url);
      if (q) {
        return {
          label: `搜索「${truncate(q, 32)}」`,
          detail: hostOf(req.url),
          status,
          url: req.url,
        };
      }
      return {
        label: `打开 ${hostOf(req.url) || truncate(req.url, 32)}`,
        detail: truncate(req.url, 48),
        status,
        url: req.url,
      };
    }
    case "read_page": {
      const chunk = parseReadChunk(action.result);
      const url = chunk?.url ?? req.url ?? action.binding?.url;
      const host = hostOf(url);
      const title = chunk?.title ? truncate(chunk.title, 34) : host || "当前页面";
      return {
        label: `阅读 ${title}`,
        detail: host && title !== host ? host : "",
        status,
        ...(url ? { url } : {}),
      };
    }
    case "click":
      return {
        label: targetLabel ? `点击「${targetLabel}」` : "点击页面控件",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "fill":
      return {
        label: targetLabel ? `填写「${targetLabel}」` : "填写输入框",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "fill_section":
      return {
        label: `批量填写 ${req.fields.length} 个字段`,
        detail: truncate(req.fields.join("、"), 36),
        status,
      };
    case "select_option":
      return {
        label: targetLabel ? `选择「${targetLabel}」` : "选择下拉项",
        detail: truncate(req.text, 28),
        status,
      };
    case "set_checked":
      return {
        label: `${req.checked ? "勾选" : "取消勾选"}${targetLabel ? `「${targetLabel}」` : "选项"}`,
        detail: hostOf(action.binding?.url),
        status,
      };
    case "extract":
      return {
        label: targetLabel ? `读取「${targetLabel}」` : "提取页面内容",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "scroll":
      return {
        label: req.direction === "up" ? "向上滚动页面" : "向下滚动页面",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "wait":
      return {
        label: "等待页面响应",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "chat_send":
      return {
        label: "发送对话消息",
        detail: truncate(req.text, 34),
        status,
      };
    case "form_plan":
      return {
        label: `规划表单字段（${req.fields.length} 项）`,
        detail: "",
        status,
      };
    case "verify_form":
      return {
        label: "核对已填写字段",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "upload_file":
      return {
        label: targetLabel ? `上传附件「${targetLabel}」` : "上传授权附件",
        detail: "",
        status,
      };
    case "submit_application":
      return {
        label: targetLabel ? `提交「${targetLabel}」` : "提交表单申请",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "verify_application":
      return {
        label: "核对提交回执",
        detail: hostOf(action.binding?.url),
        status,
      };
  }
}

export function visitedHosts(steps: ActivityStep[]): string[] {
  const seen = new Set<string>();
  const hosts: string[] = [];
  for (const step of steps) {
    const host = hostOf(step.url) || step.detail;
    if (!host?.includes(".") || /bing\.com$|google\.com$/i.test(host) || seen.has(host)) continue;
    seen.add(host);
    hosts.push(host);
  }
  return hosts;
}

export function buildRunActivity(actions: Action[], runId: string): ActivityStep[] {
  const steps: ActivityStep[] = [];
  for (const action of actions) {
    if (action.runId !== runId || action.parentId) continue;
    const item = describeAction(action);
    const prev = steps.at(-1);
    // Merge consecutive read_page chunks of the same URL so multi-chunk reads stay clean.
    if (
      action.request.type === "read_page" &&
      prev &&
      item.url &&
      prev.url === item.url &&
      prev.label === item.label
    ) {
      prev.chunks += 1;
      prev.status = item.status;
      continue;
    }
    steps.push({
      key: action.id,
      ...item,
      chunks: 1,
    });
  }
  return steps;
}
