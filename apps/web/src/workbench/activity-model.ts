import type { Action } from "@pba/contracts/workbench";

export type ActivityStatus = "running" | "done" | "approval" | "unknown" | "failed";

export interface ActivityStep {
  key: string;
  tool: string;
  label: string;
  detail: string;
  status: ActivityStatus;
  chunks: number;
  url?: string;
  permissionLevel?: "L0" | "L1" | "L2" | "L3";
  args?: string;
  receipt?: string;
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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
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

function sanitizeArgs(action: Action): string | undefined {
  const req = action.request;
  const label = action.binding?.label ? truncate(action.binding.label, 36) : "";
  switch (req.type) {
    case "navigate":
    case "open_tab":
      return truncate(req.url, 68);
    case "switch_tab":
    case "close_tab":
      return `tab=${truncate(req.tabId, 20)}`;
    case "read_page":
      return req.url ? truncate(req.url, 64) : `offset=${req.offset}`;
    case "click":
    case "extract":
    case "submit_application":
      return label || undefined;
    case "upload_file":
      return label ? `${label} (file=${truncate(req.fileId, 20)})` : `file=${truncate(req.fileId, 28)}`;
    case "fill":
      // Never echo raw typed text in tool trace (could contain personal details).
      return label ? `target=${label}` : undefined;
    case "fill_section":
      return `${req.fields.length} fields`;
    case "select_option":
      return label ? `${label} -> ${truncate(req.text, 24)}` : truncate(req.text, 28);
    case "set_checked":
      return `${label || "checkbox"}=${req.checked ? "true" : "false"}`;
    case "scroll":
      return `direction=${req.direction}`;
    case "form_plan":
      return `${req.fields.length} planned fields`;
    case "chat_send":
      return `turn=${truncate(req.turnId, 16)}`;
    default:
      return undefined;
  }
}

function sanitizeReceipt(action: Action): string | undefined {
  const raw = action.result?.trim();
  if (!raw) return undefined;
  // Never expose raw filled form values in the UI trace.
  if (action.request.type === "fill" && action.outcome === "succeeded") {
    return "已写入并校验控件值";
  }
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as {
        kind?: string;
        action?: string;
        reused?: boolean;
        total?: number;
        complete?: boolean;
        count?: number;
        reason?: string;
        selectedCount?: number;
        fileName?: string;
        accepted?: boolean;
        path?: string;
        size?: number;
        files?: unknown[];
        tabs?: unknown[];
      };
      if (parsed.kind === "article_chunk") {
        return typeof parsed.total === "number"
          ? `已读取约 ${parsed.total.toLocaleString()} 字符`
          : "已读取页面正文";
      }
      if (parsed.kind === "workspace_file_written") {
        const filePath = typeof parsed.path === "string" ? truncate(parsed.path, 36) : "工作区文件";
        const sizeText = typeof parsed.size === "number" ? `（${formatBytes(parsed.size)}）` : "";
        return `已保存到工作区 ${filePath}${sizeText}`;
      }
      if (parsed.kind === "workspace_files" || parsed.kind === "workspace_file_list") {
        const count =
          typeof parsed.count === "number"
            ? parsed.count
            : Array.isArray(parsed.files)
              ? parsed.files.length
              : 0;
        return `工作区共 ${count} 个文件`;
      }
      if (parsed.kind === "workspace_file_read") {
        const filePath = typeof parsed.path === "string" ? truncate(parsed.path, 36) : "工作区文件";
        return `已读取工作区文件 ${filePath}`;
      }
      if (parsed.kind === "form_verification") {
        return parsed.complete
          ? `已核验全部 ${parsed.count ?? 0} 项字段`
          : `核验发现未完成项（共 ${parsed.count ?? 0} 项）`;
      }
      if (parsed.kind === "read_unavailable") {
        return `页面读取受限（${truncate(parsed.reason ?? "unavailable", 32)}）`;
      }
      if (parsed.kind === "action_failed") {
        return `控件交互失败（${truncate(parsed.reason ?? "browser_operation_failed", 32)}）`;
      }
      if (parsed.kind === "tab_state") {
        const count = Array.isArray(parsed.tabs) ? `（当前 ${parsed.tabs.length} 个标签）` : "";
        if (parsed.action === "open_tab")
          return `${parsed.reused ? "已复用已有标签页" : "已在新标签页打开"}${count}`;
        if (parsed.action === "switch_tab") return `已切换活动标签页${count}`;
        if (parsed.action === "close_tab") return `已关闭标签页${count}`;
      }
      if (parsed.kind === "tab_error") {
        if (parsed.reason === "tab_limit_reached") return "标签数量已达上限（最多 5 个）";
        if (parsed.reason === "cannot_close_last_tab") return "无法关闭最后一个标签页";
        if (parsed.reason === "tab_not_found") return "目标标签页不存在";
        return `标签操作失败（${truncate(parsed.reason ?? "tab_operation_failed", 32)}）`;
      }
      if (parsed.kind === "file_control") {
        const nameHint =
          typeof parsed.fileName === "string" && parsed.fileName.trim()
            ? `：${truncate(parsed.fileName, 28)}`
            : "";
        return `文件控件元数据（已选 ${parsed.selectedCount ?? 0} 个${nameHint}）`;
      }
      if (parsed.kind === "attachment_verification") {
        const nameHint =
          typeof parsed.fileName === "string" && parsed.fileName.trim()
            ? `：${truncate(parsed.fileName, 28)}`
            : "";
        return parsed.accepted ? `已上传并核验附件${nameHint}` : `附件上传待核验${nameHint}`;
      }
    } catch {
      // Fall through to concise text fallback.
    }
  }
  if (action.outcome === "succeeded") {
    if (action.request.type === "navigate") return "页面加载完成";
    return truncate(raw, 64);
  }
  return truncate(raw, 64);
}

function describeAction(action: Action): Omit<ActivityStep, "key" | "chunks"> {
  const status = actionStatus(action);
  const req = action.request;
  const targetLabel = action.binding?.label ? truncate(action.binding.label, 34) : "";
  const args = sanitizeArgs(action);
  const receipt = sanitizeReceipt(action);
  const base = {
    tool: req.type,
    ...(action.permission?.level ? { permissionLevel: action.permission.level } : {}),
    ...(args ? { args } : {}),
    ...(receipt ? { receipt } : {}),
  };

  switch (req.type) {
    case "navigate": {
      const q = searchQueryOf(req.url);
      if (q) {
        return {
          ...base,
          label: `搜索「${truncate(q, 32)}」`,
          detail: hostOf(req.url),
          status,
          url: req.url,
        };
      }
      return {
        ...base,
        label: `打开 ${hostOf(req.url) || truncate(req.url, 32)}`,
        detail: truncate(req.url, 48),
        status,
        url: req.url,
      };
    }
    case "open_tab":
      return {
        ...base,
        label: `新标签打开 ${hostOf(req.url) || truncate(req.url, 32)}`,
        detail: truncate(req.url, 48),
        status,
        url: req.url,
      };
    case "switch_tab":
      return {
        ...base,
        label: "切换标签页",
        detail: truncate(req.tabId, 24),
        status,
      };
    case "close_tab":
      return {
        ...base,
        label: "关闭标签页",
        detail: truncate(req.tabId, 24),
        status,
      };
    case "read_page": {
      const chunk = parseReadChunk(action.result);
      const url = chunk?.url ?? req.url ?? action.binding?.url;
      const host = hostOf(url);
      const title = chunk?.title ? truncate(chunk.title, 34) : host || "当前页面";
      return {
        ...base,
        label: `阅读 ${title}`,
        detail: host && title !== host ? host : "",
        status,
        ...(url ? { url } : {}),
      };
    }
    case "click":
      return {
        ...base,
        label: targetLabel ? `点击「${targetLabel}」` : "点击页面控件",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "fill":
      return {
        ...base,
        label: targetLabel ? `填写「${targetLabel}」` : "填写输入框",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "fill_section":
      return {
        ...base,
        label: `批量填写 ${req.fields.length} 个字段`,
        detail: truncate(req.fields.join("、"), 36),
        status,
      };
    case "select_option":
      return {
        ...base,
        label: targetLabel ? `选择「${targetLabel}」` : "选择下拉项",
        detail: truncate(req.text, 28),
        status,
      };
    case "set_checked":
      return {
        ...base,
        label: `${req.checked ? "勾选" : "取消勾选"}${targetLabel ? `「${targetLabel}」` : "选项"}`,
        detail: hostOf(action.binding?.url),
        status,
      };
    case "extract":
      return {
        ...base,
        label: targetLabel ? `读取「${targetLabel}」` : "提取页面内容",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "scroll":
      return {
        ...base,
        label: req.direction === "up" ? "向上滚动页面" : "向下滚动页面",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "wait":
      return {
        ...base,
        label: "等待页面响应",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "chat_send":
      return {
        ...base,
        label: "发送对话消息",
        detail: truncate(req.text, 34),
        status,
      };
    case "form_plan":
      return {
        ...base,
        label: `规划表单字段（${req.fields.length} 项）`,
        detail: "",
        status,
      };
    case "verify_form":
      return {
        ...base,
        label: "核对已填写字段",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "upload_file":
      return {
        ...base,
        label: targetLabel ? `上传附件「${targetLabel}」` : "上传授权附件",
        detail: hostOf(action.binding?.url) || truncate(req.fileId, 28),
        status,
      };
    case "submit_application":
      return {
        ...base,
        label: targetLabel ? `提交「${targetLabel}」` : "提交表单申请",
        detail: hostOf(action.binding?.url),
        status,
      };
    case "verify_application":
      return {
        ...base,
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

export interface WorkspaceFileEvent {
  id: string;
  tool: "write_workspace_file" | "list_workspace_files" | "read_workspace_file";
  path?: string;
  subdir?: string;
  size?: number;
  count?: number;
  status: ActivityStatus;
  error?: string;
}

export function describeWorkspaceFileEvent(event: WorkspaceFileEvent): ActivityStep {
  if (event.tool === "write_workspace_file") {
    const cleanPath = event.path ? truncate(event.path, 38) : "工作区文件";
    const receipt =
      event.status === "failed"
        ? `写入失败（${truncate(event.error ?? "workspace_write_failed", 32)}）`
        : event.status === "done"
          ? `已保存到工作区 ${cleanPath}${typeof event.size === "number" ? `（${formatBytes(event.size)}）` : ""}`
          : undefined;
    return {
      key: event.id,
      tool: event.tool,
      label: `写入工作区文件「${cleanPath}」`,
      detail: event.path ? truncate(event.path, 48) : "",
      status: event.status,
      chunks: 1,
      permissionLevel: "L1",
      ...(event.path ? { args: truncate(event.path, 64) } : {}),
      ...(receipt ? { receipt } : {}),
    };
  }
  if (event.tool === "list_workspace_files") {
    const scope = event.subdir ? truncate(event.subdir, 32) : "根目录";
    const receipt =
      event.status === "failed"
        ? `读取目录失败（${truncate(event.error ?? "workspace_list_failed", 32)}）`
        : event.status === "done"
          ? `工作区共 ${event.count ?? 0} 个文件`
          : undefined;
    return {
      key: event.id,
      tool: event.tool,
      label: event.subdir ? `浏览工作区目录「${scope}」` : "浏览工作区文件",
      detail: scope,
      status: event.status,
      chunks: 1,
      permissionLevel: "L0",
      args: `subdir=${scope}`,
      ...(receipt ? { receipt } : {}),
    };
  }
  const cleanPath = event.path ? truncate(event.path, 38) : "工作区文件";
  const receipt =
    event.status === "failed"
      ? `读取失败（${truncate(event.error ?? "workspace_read_failed", 32)}）`
      : event.status === "done"
        ? `已读取工作区文件 ${cleanPath}`
        : undefined;
  return {
    key: event.id,
    tool: event.tool,
    label: `读取工作区文件「${cleanPath}」`,
    detail: event.path ? truncate(event.path, 48) : "",
    status: event.status,
    chunks: 1,
    permissionLevel: "L0",
    ...(event.path ? { args: truncate(event.path, 64) } : {}),
    ...(receipt ? { receipt } : {}),
  };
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
      if (item.receipt) prev.receipt = item.receipt;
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
