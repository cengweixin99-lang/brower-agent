import type { Profile, TaskContract } from "@pba/contracts/workbench";
import { useEffect, useRef, useState } from "react";
import { Icon } from "../ui.tsx";

export type SettingsTab = "model" | "security" | "profiles" | "runtime";
export type DefaultTaskKind = "auto" | TaskContract["kind"];

export interface WorkbenchSettingsSnapshot {
  mode: string;
  provider: string;
  modelId: string;
  visionModelId?: string;
  baseUrl: string;
  keyConfigured: boolean;
  keyStorage?: "keychain" | "env";
  maxRequests: number;
  tokenBudget: number;
  browserMode: string;
  allowModelCalls: boolean;
  editable: boolean;
}

const MAX_REQUESTS_MIN = 1;
const MAX_REQUESTS_MAX = 200;
const TOKEN_BUDGET_MIN = 10_000;
const TOKEN_BUDGET_MAX = 10_000_000;

function parseIntegerSetting(raw: string): number | null {
  const cleaned = raw.trim().replace(/[,_\s]/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isSafeInteger(value) ? value : null;
}

function formatSettingsError(codeOrMessage: string): string {
  switch (codeOrMessage) {
    case "invalid_token_budget":
      return `单轮 Token 预算需为 ${TOKEN_BUDGET_MIN.toLocaleString()} ～ ${TOKEN_BUDGET_MAX.toLocaleString()} 之间的整数。`;
    case "invalid_max_requests":
      return `单轮最大请求次数需为 ${MAX_REQUESTS_MIN} ～ ${MAX_REQUESTS_MAX} 之间的整数。`;
    case "invalid_base_url":
      return "模型接口 Base URL 格式无效，请填写合法的 http:// 或 https:// 地址。";
    case "invalid_model_id":
      return "模型 ID 不能为空且不能包含换行符。";
    case "invalid_vision_model_id":
      return "视觉/复杂任务升级模型 ID 格式无效。";
    case "invalid_api_key":
      return "API Key 格式无效，请检查是否包含换行或超出长度限制。";
    case "keychain_unavailable":
      return "系统钥匙串当前不可用，无法加密保存 API Key。";
    case "settings_read_only":
      return "当前工作台配置为只读模式，无法在此修改。";
    default:
      return codeOrMessage;
  }
}

function formatDiagnosticsTimestamp(date = new Date()): string {
  return date.toISOString().replace("T", "_").replace(/[:.]/g, "-").slice(0, 19);
}

const PERMISSION_MODES: {
  id: DefaultTaskKind;
  title: string;
  badge?: string;
  desc: string;
}[] = [
  {
    id: "auto",
    title: "智能审批",
    badge: "推荐",
    desc: "普通浏览、搜索和信息整理自动放行；涉及提交、投递、上传、删除或支付等高风险操作时自动拦截并弹窗确认。",
  },
  {
    id: "fill_form",
    title: "允许填写，禁止提交",
    desc: "允许助手填写和核对网页表单，但在权限层硬性锁死所有提交与外发动作，适合简历草稿或重要表单预填。",
  },
  {
    id: "inspect_form",
    title: "严格只读浏览",
    desc: "权限层禁止任何写入操作（填写、勾选、上传、提交均被拦截），仅用于安全审查页面结构与信息提取。",
  },
];

export function SettingsDialog({
  open,
  initialTab = "model",
  onClose,
  onSaved,
  workspaceId,
  profiles,
  profileId,
  onSelectProfile,
  onCreateProfile,
  defaultTaskKind,
  onChangeDefaultTaskKind,
  connected,
  busy,
}: {
  open: boolean;
  initialTab?: SettingsTab;
  onClose: () => void;
  onSaved?: () => void;
  workspaceId?: string;
  profiles: Profile[];
  profileId: string;
  onSelectProfile: (id: string) => void;
  onCreateProfile: () => void;
  defaultTaskKind: DefaultTaskKind;
  onChangeDefaultTaskKind: (kind: DefaultTaskKind) => void;
  connected: boolean;
  busy: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [settings, setSettings] = useState<WorkbenchSettingsSnapshot | null>(null);
  const [modelId, setModelId] = useState("");
  const [visionModelId, setVisionModelId] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [maxRequests, setMaxRequests] = useState("60");
  const [tokenBudget, setTokenBudget] = useState("2000000");
  const [loading, setLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exportingDiag, setExportingDiag] = useState(false);
  const [diagFeedback, setDiagFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirmClearProfileId, setConfirmClearProfileId] = useState<string | null>(null);
  const [clearingProfileId, setClearingProfileId] = useState<string | null>(null);
  const [profileFeedback, setProfileFeedback] = useState<{ ok: boolean; message: string } | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      setActiveTab(initialTab);
      setTestResult(null);
      setDiagFeedback(null);
      setConfirmClearProfileId(null);
      setClearingProfileId(null);
      setProfileFeedback(null);
      setNotice("");
      setError("");
      setApiKey("");
      setLoading(true);
      void fetch("/workbench-api/settings", { signal: AbortSignal.timeout(8000) })
        .then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return (await r.json()) as WorkbenchSettingsSnapshot;
        })
        .then((data) => {
          setSettings(data);
          setModelId(data.modelId);
          setVisionModelId(data.visionModelId ?? "");
          setBaseUrl(data.baseUrl);
          setMaxRequests(String(data.maxRequests));
          setTokenBudget(String(data.tokenBudget));
        })
        .catch((e) => setError(`加载配置失败：${String(e)}`))
        .finally(() => setLoading(false));
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open, initialTab]);

  async function runTest() {
    setTesting(true);
    setTestResult(null);
    setError("");
    try {
      const response = await fetch("/workbench-api/settings/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(8000),
      });
      const data = (await response.json()) as { ok: boolean; message: string; error?: string };
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      setTestResult({ ok: data.ok, message: data.message });
    } catch (e) {
      setTestResult({ ok: false, message: `测试失败：${String(e)}` });
    } finally {
      setTesting(false);
    }
  }

  async function save() {
    if (!settings?.editable || saving) return;
    setError("");
    setNotice("");

    const trimmedModelId = modelId.trim();
    const trimmedVisionModelId = visionModelId.trim();
    const trimmedBaseUrl = baseUrl.trim();
    if (!trimmedModelId || /[\r\n]/.test(trimmedModelId)) {
      setError(formatSettingsError("invalid_model_id"));
      return;
    }
    if (trimmedBaseUrl) {
      try {
        const parsed = new URL(trimmedBaseUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          setError(formatSettingsError("invalid_base_url"));
          return;
        }
      } catch {
        setError(formatSettingsError("invalid_base_url"));
        return;
      }
    }
    const parsedMaxRequests = parseIntegerSetting(maxRequests);
    if (
      parsedMaxRequests === null ||
      parsedMaxRequests < MAX_REQUESTS_MIN ||
      parsedMaxRequests > MAX_REQUESTS_MAX
    ) {
      setError(formatSettingsError("invalid_max_requests"));
      return;
    }
    const parsedTokenBudget = parseIntegerSetting(tokenBudget);
    if (
      parsedTokenBudget === null ||
      parsedTokenBudget < TOKEN_BUDGET_MIN ||
      parsedTokenBudget > TOKEN_BUDGET_MAX
    ) {
      setError(formatSettingsError("invalid_token_budget"));
      return;
    }

    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        modelId: trimmedModelId,
        visionModelId: trimmedVisionModelId,
        maxRequests: parsedMaxRequests,
        tokenBudget: parsedTokenBudget,
      };
      if (trimmedBaseUrl) payload.baseUrl = trimmedBaseUrl;
      if (apiKey.trim()) payload.apiKey = apiKey.trim();
      const response = await fetch("/workbench-api/settings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      const data = (await response.json()) as WorkbenchSettingsSnapshot & { error?: string };
      if (!response.ok) {
        throw new Error(formatSettingsError(data.error ?? `HTTP ${response.status}`));
      }
      setSettings(data);
      setVisionModelId(data.visionModelId ?? "");
      setMaxRequests(String(data.maxRequests));
      setTokenBudget(String(data.tokenBudget));
      setApiKey("");
      setNotice(
        data.keyStorage === "keychain"
          ? "已保存设置（API Key 通过系统钥匙串加密保存，不写入 .env 或 Git）；重启桌面端后新任务将使用新配置。"
          : "已保存到本地 .env（密钥不会回显，不进入 Git）；重启桌面端后新任务将使用新配置。",
      );
      onSaved?.();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(`保存失败：${message}`);
    } finally {
      setSaving(false);
    }
  }

  async function exportDiagnostics() {
    if (exportingDiag) return;
    setExportingDiag(true);
    setDiagFeedback(null);
    try {
      const response = await fetch("/workbench-api/diagnostics/export", {
        ...(workspaceId ? { headers: { "x-pba-workspace-id": workspaceId } } : {}),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        let detail = `HTTP ${response.status}`;
        try {
          const errData = (await response.json()) as { error?: string };
          if (errData.error) detail = errData.error;
        } catch {
          /* Ignore non-JSON error body. */
        }
        throw new Error(detail);
      }
      const data: unknown = await response.json();
      const jsonText = JSON.stringify(data, null, 2);
      const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `browse-agent-diagnostics-${formatDiagnosticsTimestamp()}.json`;
      anchor.rel = "noopener";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDiagFeedback({
        ok: true,
        message: "已导出脱敏诊断包（已剥离 API Key、Cookie、URL 查询参数与表单原文）。",
      });
    } catch (e) {
      setDiagFeedback({
        ok: false,
        message: `诊断包导出失败：${String(e)}`,
      });
    } finally {
      setExportingDiag(false);
    }
  }

  async function clearProfileData(profile: Profile) {
    if (clearingProfileId) return;
    setClearingProfileId(profile.id);
    setProfileFeedback(null);
    try {
      const response = await fetch(`/workbench-api/profiles/${encodeURIComponent(profile.id)}/clear-data`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(workspaceId ? { "x-pba-workspace-id": workspaceId } : {}),
        },
        body: "{}",
        signal: AbortSignal.timeout(10000),
      });
      let data: { ok?: boolean; cleared?: boolean; error?: string } = {};
      try {
        data = (await response.json()) as { ok?: boolean; cleared?: boolean; error?: string };
      } catch {
        /* Ignore non-JSON error body. */
      }
      if (!response.ok) {
        setConfirmClearProfileId(null);
        if (response.status === 409 || data.error === "profile_in_use") {
          setProfileFeedback({
            ok: false,
            message: "该身份正有任务执行中，请先停止任务后再清除",
          });
          return;
        }
        if (response.status === 501 || data.error === "desktop_bridge_unavailable") {
          setProfileFeedback({
            ok: false,
            message: "当前未连接桌面浏览器桥接，暂无法清除站点数据。",
          });
          return;
        }
        setProfileFeedback({
          ok: false,
          message: `清除失败：${data.error ?? `HTTP ${response.status}`}`,
        });
        return;
      }
      if (data.ok === false) {
        setConfirmClearProfileId(null);
        setProfileFeedback({
          ok: false,
          message: `清除失败：${data.error ?? "桌面浏览器未完成清理"}`,
        });
        return;
      }
      setConfirmClearProfileId(null);
      setProfileFeedback({
        ok: true,
        message: `已清除「${profile.name}」的站点 Cookie 与缓存`,
      });
    } catch (e) {
      setConfirmClearProfileId(null);
      setProfileFeedback({
        ok: false,
        message: `清除失败：${String(e)}`,
      });
    } finally {
      setClearingProfileId(null);
    }
  }

  const permSubtitle =
    defaultTaskKind === "inspect_form"
      ? "严格只读"
      : defaultTaskKind === "fill_form"
        ? "禁止提交"
        : "智能审批";

  const navItems: {
    id: SettingsTab;
    label: string;
    subtitle: string;
    tone: "blue" | "green" | "purple" | "orange";
  }[] = [
    { id: "model", label: "模型与接口", subtitle: "Base URL · Key", tone: "blue" },
    { id: "security", label: "安全与权限", subtitle: permSubtitle, tone: "green" },
    { id: "profiles", label: "浏览器身份", subtitle: `${profiles.length} 个隔离环境`, tone: "purple" },
    { id: "runtime", label: "运行与额度", subtitle: "请求次数 · 预算", tone: "orange" },
  ];

  const activeTitle =
    activeTab === "model"
      ? {
          title: "模型与接口",
          desc:
            settings?.keyStorage === "keychain"
              ? "API Key 由系统钥匙串加密存储，其余配置仅保存在本机工作区，不写入对话历史或 Git。"
              : "仅存储在本机工作区 .env，密钥不回显、不写入对话历史或 Git。",
        }
      : activeTab === "security"
        ? {
            title: "安全与权限",
            desc: "由运行时权限闸门强制执行，确保模型操作严格受控、敏感动作必须经你确认。",
          }
        : activeTab === "profiles"
          ? {
              title: "浏览器身份（Profile）",
              desc: "每个身份拥有独立的浏览器 Cookie 与登录态，用于多账号隔离或测试环境隔离。",
            }
          : {
              title: "运行与额度",
              desc: "控制单轮任务的模型调用上限与 Token 预算，避免异常循环导致过度消耗。",
            };

  return (
    <dialog
      ref={ref}
      className="wb-settings-dialog"
      aria-label="模型与工作台设置"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="wb-settings-shell">
        <aside className="wb-settings-sidebar" aria-label="设置分类">
          <div className="wb-settings-sidebar-title">设置</div>
          <nav className="wb-settings-nav">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="wb-settings-nav-item"
                aria-current={activeTab === item.id ? "page" : undefined}
                onClick={() => {
                  setActiveTab(item.id);
                  setConfirmClearProfileId(null);
                }}
              >
                <span className="wb-settings-nav-badge" data-tone={item.tone} aria-hidden="true">
                  {item.id === "model" ? (
                    <Icon name="spark" />
                  ) : item.id === "security" ? (
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M8 1.6 13.2 3.7v4.1c0 3.3-2.2 5.6-5.2 6.6-3-1-5.2-3.3-5.2-6.6V3.7L8 1.6Z"
                        stroke="#ffffff"
                        strokeWidth="1.45"
                        strokeLinejoin="round"
                      />
                    </svg>
                  ) : item.id === "profiles" ? (
                    <Icon name="lock" />
                  ) : (
                    <Icon name="clock" />
                  )}
                </span>
                <span className="wb-settings-nav-text">
                  <strong>{item.label}</strong>
                  <small>{item.subtitle}</small>
                </span>
              </button>
            ))}
          </nav>
        </aside>

        <div className="wb-settings-main">
          <div className="wb-settings-head">
            <div>
              <h3>{activeTitle.title}</h3>
              <p>{activeTitle.desc}</p>
            </div>
            <button type="button" className="wb-alert-dismiss" aria-label="关闭设置" onClick={onClose}>
              ×
            </button>
          </div>

          <div className="wb-settings-body">
            {activeTab === "model" &&
              (loading ? (
                <p className="wb-settings-loading">正在读取当前配置…</p>
              ) : (
                <>
                  {settings && (
                    <div className="wb-settings-summary">
                      <span>
                        模式：<strong>{settings.mode === "pi" ? "真实 Pi 模型" : "本地模拟模式"}</strong>
                      </span>
                      <span>
                        Provider：<strong>{settings.provider}</strong>
                      </span>
                      <span className="wb-settings-key-status">
                        API Key：
                        <strong data-ok={settings.keyConfigured ? "true" : "false"}>
                          {settings.keyConfigured ? "已配置（不回显）" : "未配置"}
                        </strong>
                        {settings.keyStorage && (
                          <span
                            className="wb-key-storage-badge"
                            data-storage={settings.keyStorage}
                            title={
                              settings.keyStorage === "keychain"
                                ? "API Key 已通过系统钥匙串加密保存"
                                : "API Key 当前保存在本地 .env 配置文件"
                            }
                          >
                            {settings.keyStorage === "keychain" ? "系统钥匙串加密" : ".env 本地配置"}
                          </span>
                        )}
                      </span>
                    </div>
                  )}

                  <div className="wb-settings-card">
                    <label className="wb-settings-field">
                      <span>模型接口 Base URL</span>
                      <input
                        type="url"
                        value={baseUrl}
                        disabled={!settings?.editable}
                        onChange={(e) => setBaseUrl(e.target.value)}
                        placeholder="https://api.example.com/v1"
                      />
                    </label>

                    <label className="wb-settings-field">
                      <span>模型 ID</span>
                      <input
                        type="text"
                        value={modelId}
                        disabled={!settings?.editable}
                        onChange={(e) => setModelId(e.target.value)}
                        placeholder="例如 gpt-6.2-sol"
                      />
                    </label>

                    <label className="wb-settings-field">
                      <span>视觉/复杂任务升级模型（选填）</span>
                      <input
                        type="text"
                        value={visionModelId}
                        disabled={!settings?.editable}
                        onChange={(e) => setVisionModelId(e.target.value)}
                        placeholder="留空则复用主模型"
                      />
                    </label>

                    <label className="wb-settings-field">
                      <span>更新 API Key（留空则保持现有密钥不变）</span>
                      <input
                        type="password"
                        autoComplete="off"
                        value={apiKey}
                        disabled={!settings?.editable}
                        onChange={(e) => setApiKey(e.target.value)}
                        placeholder={settings?.keyConfigured ? "已配置 · 输入新密钥以替换" : "sk-..."}
                      />
                    </label>
                  </div>

                  {testResult && (
                    <p
                      className="wb-settings-feedback"
                      data-ok={testResult.ok ? "true" : "false"}
                      role="status"
                    >
                      {testResult.message}
                    </p>
                  )}
                  {notice && (
                    <p className="wb-settings-feedback" data-ok="true" role="status">
                      {notice}
                    </p>
                  )}
                  {error && (
                    <p className="wb-settings-feedback" data-ok="false" role="alert">
                      {error}
                    </p>
                  )}
                </>
              ))}

            {activeTab === "security" && (
              <>
                <div className="wb-settings-card">
                  <div className="wb-settings-card-head">
                    <span>默认操作权限策略</span>
                  </div>
                  <div className="wb-perm-mode-list">
                    {PERMISSION_MODES.map((mode) => {
                      const selected = defaultTaskKind === mode.id;
                      return (
                        <label
                          key={mode.id}
                          className="wb-perm-mode-item"
                          data-selected={selected ? "true" : undefined}
                        >
                          <input
                            type="radio"
                            name="default-permission-mode"
                            className="wb-perm-radio-input"
                            checked={selected}
                            onChange={() => onChangeDefaultTaskKind(mode.id)}
                          />
                          <span className="wb-perm-mode-copy">
                            <span className="wb-perm-mode-title">
                              <strong>{mode.title}</strong>
                              {mode.badge && <span className="wb-profile-badge">{mode.badge}</span>}
                            </span>
                            <small>{mode.desc}</small>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  <p className="wb-settings-hint">
                    即时生效并保存在本机；你在对话中也可以直接说明「只看表单不提交」来临时收紧单轮权限。
                  </p>
                </div>

                <div className="wb-settings-card">
                  <div className="wb-settings-card-head">
                    <span>始终生效的内置安全护栏</span>
                  </div>
                  <ul className="wb-guardrail-list">
                    <li>
                      <strong>高风险操作审批</strong>
                      ：提交表单、简历投递、上传文件、删除或外发消息前自动挂起等待确认。
                    </li>
                    <li>
                      <strong>人机随时接管</strong>
                      ：登录、验证码、支付页面或你直接点击网页时，立即交由你接管控制。
                    </li>
                    <li>
                      <strong>凭据本地隔离</strong>：API Key 与浏览器登录态仅存本机，不写入对话记录、日志或
                      Git。
                    </li>
                  </ul>
                </div>
              </>
            )}

            {activeTab === "profiles" && (
              <>
                <div className="wb-settings-card">
                  <label className="wb-settings-field">
                    <span>新对话默认使用的身份</span>
                    <select
                      className="wb-settings-select"
                      disabled={busy || !connected}
                      aria-label="Profile"
                      value={profileId}
                      onChange={(e) => onSelectProfile(e.target.value)}
                    >
                      {profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="wb-settings-hint">
                    已有对话会继续沿用创建时绑定的身份；修改这里只影响之后点击「新对话」时使用的浏览器登录环境。
                  </p>
                </div>

                <div className="wb-settings-card">
                  <div className="wb-settings-card-head">
                    <span>全部独立身份（{profiles.length}）</span>
                    <button
                      type="button"
                      className="wb-btn-secondary"
                      disabled={busy || !connected}
                      onClick={onCreateProfile}
                    >
                      <Icon name="lock" />
                      新增独立身份
                    </button>
                  </div>
                  <ul className="wb-profile-list">
                    {profiles.map((p) => {
                      const active = p.id === profileId;
                      const confirming = confirmClearProfileId === p.id;
                      const clearing = clearingProfileId === p.id;
                      return (
                        <li
                          key={p.id}
                          className="wb-profile-item"
                          data-selected={active ? "true" : undefined}
                          data-confirming={confirming ? "true" : undefined}
                        >
                          <button
                            type="button"
                            className="wb-profile-row"
                            disabled={busy || !connected || clearing}
                            onClick={() => onSelectProfile(p.id)}
                          >
                            <span className="wb-profile-row-left">
                              <Icon name="lock" />
                              <span className="wb-profile-name">{p.name}</span>
                            </span>
                            {active && <span className="wb-profile-badge">新对话默认</span>}
                          </button>
                          <div className="wb-profile-row-actions">
                            {confirming ? (
                              <div className="wb-profile-clear-confirm">
                                <button
                                  type="button"
                                  className="wb-profile-clear-confirm-btn"
                                  disabled={busy || !connected || clearing}
                                  onClick={() => void clearProfileData(p)}
                                >
                                  {clearing ? "清除中…" : "确认清除？"}
                                </button>
                                <button
                                  type="button"
                                  className="wb-profile-clear-cancel-btn"
                                  disabled={clearing}
                                  onClick={() => setConfirmClearProfileId(null)}
                                >
                                  取消
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                className="wb-profile-clear-btn"
                                disabled={busy || !connected || clearingProfileId !== null}
                                onClick={() => {
                                  setConfirmClearProfileId(p.id);
                                }}
                              >
                                清除站点数据
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  {profileFeedback && (
                    <p
                      className="wb-settings-feedback"
                      data-ok={profileFeedback.ok ? "true" : "false"}
                      role={profileFeedback.ok ? "status" : "alert"}
                    >
                      {profileFeedback.message}
                    </p>
                  )}
                </div>
              </>
            )}

            {activeTab === "runtime" &&
              (loading ? (
                <p className="wb-settings-loading">正在读取当前配置…</p>
              ) : (
                <>
                  <div className="wb-settings-card">
                    <div className="wb-settings-grid">
                      <label className="wb-settings-field">
                        <span>
                          单轮最大请求次数（{MAX_REQUESTS_MIN} ～ {MAX_REQUESTS_MAX}）
                        </span>
                        <input
                          type="number"
                          min={MAX_REQUESTS_MIN}
                          max={MAX_REQUESTS_MAX}
                          value={maxRequests}
                          disabled={!settings?.editable}
                          onChange={(e) => setMaxRequests(e.target.value)}
                        />
                      </label>
                      <label className="wb-settings-field">
                        <span>
                          单轮 Token 预算（{TOKEN_BUDGET_MIN.toLocaleString()} ～{" "}
                          {TOKEN_BUDGET_MAX.toLocaleString()}）
                        </span>
                        <input
                          type="number"
                          min={TOKEN_BUDGET_MIN}
                          max={TOKEN_BUDGET_MAX}
                          step={10000}
                          value={tokenBudget}
                          disabled={!settings?.editable}
                          onChange={(e) => setTokenBudget(e.target.value)}
                        />
                      </label>
                    </div>
                    <p className="wb-settings-hint">
                      达到单轮额度上限后任务会自动暂停并保留当前网页状态，你可以在对话中一键追加额度继续执行。
                    </p>
                    {settings && (
                      <div className="wb-settings-meta-row">
                        <span>浏览器执行模式：{settings.browserMode}</span>
                        <span>连接状态：{connected ? "在线" : "重连中"}</span>
                      </div>
                    )}
                  </div>

                  <div className="wb-settings-card" data-diagnostics-card="true">
                    <div className="wb-settings-card-head">
                      <span>脱敏诊断与排障</span>
                      <span className="wb-settings-safe-pill">不含凭据</span>
                    </div>
                    <p className="wb-settings-hint">
                      导出最近运行记录、费用统计与错误摘要用于排障；自动移除 API Key、Cookie、URL
                      查询参数及表单输入原文。
                    </p>
                    <div className="wb-settings-diag-actions">
                      <button
                        type="button"
                        className="wb-btn-secondary"
                        disabled={exportingDiag || !connected}
                        onClick={() => void exportDiagnostics()}
                      >
                        <Icon name="download" className="wb-diag-export-icon" />
                        <span>{exportingDiag ? "正在生成诊断包…" : "导出脱敏诊断包 (.json)"}</span>
                      </button>
                    </div>
                    {diagFeedback && (
                      <p
                        className="wb-settings-feedback"
                        data-ok={diagFeedback.ok ? "true" : "false"}
                        role="status"
                      >
                        {diagFeedback.message}
                      </p>
                    )}
                  </div>

                  {notice && (
                    <p className="wb-settings-feedback" data-ok="true" role="status">
                      {notice}
                    </p>
                  )}
                  {error && (
                    <p className="wb-settings-feedback" data-ok="false" role="alert">
                      {error}
                    </p>
                  )}
                </>
              ))}
          </div>

          <div className="wb-settings-foot">
            <div>
              {activeTab === "model" && (
                <button
                  type="button"
                  className="wb-btn-secondary"
                  disabled={testing || loading}
                  onClick={() => void runTest()}
                >
                  {testing ? "正在测试连通性…" : "测试接口连通性"}
                </button>
              )}
            </div>
            <div className="wb-settings-foot-right">
              <button type="button" className="wb-btn-secondary" onClick={onClose}>
                关闭
              </button>
              {(activeTab === "model" || activeTab === "runtime") && settings?.editable && (
                <button
                  type="button"
                  className="wb-btn-primary"
                  disabled={saving || loading}
                  onClick={() => void save()}
                >
                  {saving ? "保存中…" : settings.keyStorage === "keychain" ? "保存设置" : "保存到本地 .env"}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </dialog>
  );
}
