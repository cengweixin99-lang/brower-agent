import type { CommandMeta, ConversationView, Run } from "@pba/contracts/workbench";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../ui.tsx";
import { buildRunActivity } from "./activity-model.ts";
import { type LoginMode, upsertVerifiedLogin, type VerifiedLoginRecord } from "./streaming-model.ts";

export type WorkbenchUuid = ReturnType<typeof crypto.randomUUID>;

export interface WorkbenchCommandMeta extends CommandMeta {
  commandId: WorkbenchUuid;
}

export type WorkbenchCommandFn = (
  path: string,
  conversationId: string,
  body: WorkbenchCommandMeta & Record<string, unknown>,
) => Promise<unknown>;

const verifiedLoginsByConversation = new Map<string, VerifiedLoginRecord[]>();
const verifiedLoginListeners = new Set<() => void>();

export function recordVerifiedLogin(conversationId: string, record: VerifiedLoginRecord): void {
  const current = verifiedLoginsByConversation.get(conversationId) ?? [];
  const next = upsertVerifiedLogin(current, record);
  verifiedLoginsByConversation.set(conversationId, next);
  for (const listener of verifiedLoginListeners) listener();
}

export function useVerifiedLogins(conversationId: string): VerifiedLoginRecord[] {
  const [records, setRecords] = useState<VerifiedLoginRecord[]>(
    () => verifiedLoginsByConversation.get(conversationId) ?? [],
  );
  useEffect(() => {
    const sync = () => setRecords(verifiedLoginsByConversation.get(conversationId) ?? []);
    sync();
    verifiedLoginListeners.add(sync);
    return () => {
      verifiedLoginListeners.delete(sync);
    };
  }, [conversationId]);
  return records;
}

function formatVerifiedTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return "";
  try {
    return new Date(timestamp).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

export function VerifiedLoginCard({ record }: { record: VerifiedLoginRecord }) {
  const modeLabel = record.mode === "password" ? "账号密码登录" : "二维码登录";
  const timeLabel = formatVerifiedTime(record.verifiedAt);
  return (
    <div
      className="wb-verified-login-card"
      data-login-state="verified"
      data-login-mode={record.mode}
      data-run-id={record.runId}
      role="status"
    >
      <div className="wb-verified-login-main">
        <span className="wb-verified-login-icon" aria-hidden="true">
          <Icon name="check" />
        </span>
        <span className="wb-verified-login-title">✅ 已完成登录验证 · {record.host}</span>
      </div>
      <div className="wb-verified-login-meta">
        <span className="wb-verified-login-badge">{modeLabel}</span>
        {record.title && record.title !== record.host && (
          <span className="wb-verified-login-page" title={record.title}>
            {record.title}
          </span>
        )}
        {timeLabel && <span className="wb-verified-login-time">{timeLabel}</span>}
      </div>
    </div>
  );
}

type HandoffGateKind = "login_qr" | "login_form" | "human_verify" | "app_redirect" | "none";

interface HandoffStatusSnapshot {
  url: string;
  title: string;
  requiresLogin: boolean;
  hasQrCode: boolean;
  hasPasswordInput: boolean;
  loginError: string | null;
  screenshot: string | null;
  mimeType: "image/jpeg";
  gateKind?: HandoffGateKind;
  qrScreenshot?: string | null;
}

const POLL_BACKOFF_MS = [2500, 5000, 10000] as const;

function resolveGateKind(status: HandoffStatusSnapshot | null): HandoffGateKind {
  if (!status) return "none";
  if (status.gateKind) return status.gateKind;
  if (status.hasQrCode) return "login_qr";
  if (status.hasPasswordInput || status.requiresLogin) return "login_form";
  return "none";
}

function hostFromUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname || rawUrl;
  } catch {
    return rawUrl || "当前页面";
  }
}

async function fetchHandoffStatus(
  conversationId: string,
  workspaceId: string,
  withImage = true,
  signal?: AbortSignal,
): Promise<HandoffStatusSnapshot | null> {
  const params = new URLSearchParams();
  if (workspaceId) params.set("workspaceId", workspaceId);
  if (!withImage) params.set("image", "0");
  const query = params.toString();
  const response = await fetch(
    `/workbench-api/conversations/${encodeURIComponent(conversationId)}/handoff-status${query ? `?${query}` : ""}`,
    {
      signal: signal ?? AbortSignal.timeout(8000),
      ...(workspaceId ? { headers: { "x-pba-workspace-id": workspaceId } } : {}),
    },
  );
  if (!response.ok) return null;
  return (await response.json()) as HandoffStatusSnapshot;
}

export interface HandoffLoginCardProps {
  view: ConversationView;
  run: Run;
  busy: boolean;
  onResume: () => Promise<void>;
  inline?: boolean;
  onVerified?: (record: VerifiedLoginRecord) => void;
}

export function HandoffLoginCard({
  view,
  run,
  busy,
  onResume,
  inline = false,
  onVerified,
}: HandoffLoginCardProps) {
  const [status, setStatus] = useState<HandoffStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [loginMode, setLoginMode] = useState<LoginMode>("qr");
  const [showFullViewport, setShowFullViewport] = useState(false);
  const [receipt, setReceipt] = useState<{ ok: boolean; text: string } | null>(null);
  const [verifyFailed, setVerifyFailed] = useState(false);
  const sawLoginWallRef = useRef(false);
  const initialLoginUrlRef = useRef("");
  const autoResumedRef = useRef(false);
  const statusRef = useRef<HandoffStatusSnapshot | null>(null);
  statusRef.current = status;
  const loginModeRef = useRef<LoginMode>(loginMode);
  loginModeRef.current = loginMode;
  const actionsCountRef = useRef(0);
  actionsCountRef.current = buildRunActivity(view.actions, run.id).length;
  const leaseEpochRef = useRef(view.lease.epoch);
  leaseEpochRef.current = view.lease.epoch;
  const browserUrlRef = useRef(view.browser.url);
  browserUrlRef.current = view.browser.url;
  const browserTitleRef = useRef(view.browser.title);
  browserTitleRef.current = view.browser.title;
  const canResume = view.allowedCommands.includes("resume");
  const canResumeRef = useRef(canResume);
  canResumeRef.current = canResume;
  const onResumeRef = useRef(onResume);
  onResumeRef.current = onResume;
  const onVerifiedRef = useRef(onVerified);
  onVerifiedRef.current = onVerified;

  const commitVerifiedLogin = useCallback(
    (next: HandoffStatusSnapshot | null) => {
      const verifiedUrl = next?.url || statusRef.current?.url || browserUrlRef.current;
      const verifiedHost = hostFromUrl(verifiedUrl);
      const record: VerifiedLoginRecord = {
        id: `${run.id}:${leaseEpochRef.current}:${verifiedHost}`,
        runId: run.id,
        host: verifiedHost,
        title: next?.title || statusRef.current?.title || browserTitleRef.current || verifiedHost,
        mode: loginModeRef.current,
        verifiedAt: Date.now(),
        afterStepCount: actionsCountRef.current,
      };
      recordVerifiedLogin(view.conversation.id, record);
      onVerifiedRef.current?.(record);
    },
    [run.id, view.conversation.id],
  );

  const applySnapshot = useCallback(
    (next: HandoffStatusSnapshot) => {
      setStatus(next);
      const nextGate = resolveGateKind(next);
      if (next.requiresLogin || nextGate !== "none") {
        if (!sawLoginWallRef.current) {
          sawLoginWallRef.current = true;
          initialLoginUrlRef.current = next.url;
        }
        if (next.loginError) {
          setReceipt({
            ok: false,
            text: `检测到登录异常：${next.loginError}。请重新扫码或在右侧页面修正后继续。`,
          });
        }
        return;
      }
      if (
        sawLoginWallRef.current &&
        !next.loginError &&
        next.url &&
        next.url !== initialLoginUrlRef.current &&
        canResumeRef.current &&
        !autoResumedRef.current
      ) {
        autoResumedRef.current = true;
        setVerifyFailed(false);
        setReceipt({
          ok: true,
          text: `已检测到页面验证通过（${hostFromUrl(next.url)}），正在自动继续观察网页…`,
        });
        commitVerifiedLogin(next);
        void onResumeRef.current();
      }
    },
    [commitVerifiedLogin],
  );

  useEffect(() => {
    sawLoginWallRef.current = false;
    initialLoginUrlRef.current = "";
    autoResumedRef.current = false;
    setLoginMode("qr");
    setShowFullViewport(false);
    setReceipt(null);
    setVerifyFailed(false);
    setLoading(true);

    let cancelled = false;
    let timerId: number | undefined;
    let inFlight = false;
    let errorStreak = 0;
    let activeController: AbortController | null = null;

    const clearTimer = () => {
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
        timerId = undefined;
      }
    };

    const scheduleNext = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      clearTimer();
      const delay = POLL_BACKOFF_MS[Math.min(errorStreak, POLL_BACKOFF_MS.length - 1)] ?? 2500;
      timerId = window.setTimeout(() => {
        timerId = undefined;
        void poll();
      }, delay);
    };

    const poll = async () => {
      if (cancelled || inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      const timeout = window.setTimeout(() => controller.abort(), 7500);
      try {
        const next = await fetchHandoffStatus(
          view.conversation.id,
          view.conversation.workspaceId,
          true,
          controller.signal,
        );
        if (cancelled) return;
        if (next) {
          errorStreak = 0;
          applySnapshot(next);
        } else {
          errorStreak = Math.min(errorStreak + 1, POLL_BACKOFF_MS.length - 1);
        }
      } catch {
        if (!cancelled) {
          errorStreak = Math.min(errorStreak + 1, POLL_BACKOFF_MS.length - 1);
        }
      } finally {
        window.clearTimeout(timeout);
        if (activeController === controller) activeController = null;
        inFlight = false;
        if (!cancelled) {
          setLoading(false);
          scheduleNext();
        }
      }
    };

    const onVisibilityChange = () => {
      if (cancelled) return;
      if (document.visibilityState === "hidden") {
        clearTimer();
        activeController?.abort();
      } else {
        clearTimer();
        void poll();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    if (document.visibilityState !== "hidden") {
      void poll();
    }

    return () => {
      cancelled = true;
      clearTimer();
      activeController?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [applySnapshot, view.conversation.id, view.conversation.workspaceId]);

  async function refreshPreview() {
    setChecking(true);
    try {
      const next = await fetchHandoffStatus(view.conversation.id, view.conversation.workspaceId, true);
      if (next) applySnapshot(next);
    } catch {
      setReceipt({ ok: false, text: "暂时无法读取当前页面画面，请稍后重试或检查右侧浏览器。" });
    } finally {
      setChecking(false);
    }
  }

  async function verifyAndResume() {
    if (!canResume) return;
    setChecking(true);
    setReceipt(null);
    try {
      const next = await fetchHandoffStatus(view.conversation.id, view.conversation.workspaceId, true);
      if (next) {
        setStatus(next);
        const nextGate = resolveGateKind(next);
        if (next.loginError) {
          setVerifyFailed(true);
          setReceipt({
            ok: false,
            text: `登录未通过：${next.loginError}。当前仍保持登录等待，请修正后重新核验。`,
          });
          return;
        }
        if (next.requiresLogin || nextGate !== "none") {
          sawLoginWallRef.current = true;
          if (!initialLoginUrlRef.current) initialLoginUrlRef.current = next.url;
          setVerifyFailed(true);
          const nextHost = hostFromUrl(next.url);
          setReceipt({
            ok: false,
            text:
              nextGate === "human_verify"
                ? `核验未通过：当前页面仍在人机安全验证中（${nextHost}）。请先在右侧浏览器完成滑块或验证码，再点击核验。`
                : nextGate === "app_redirect"
                  ? `核验未通过：页面仍显示跳转 App 遮罩（${nextHost}）。请先在右侧浏览器关闭弹窗或切至网页版，再点击核验。`
                  : `核验未通过：当前页面仍在登录验证页（${nextHost}）。请先扫码或在右侧完成登录，再点击核验。`,
          });
          return;
        }
      }
      autoResumedRef.current = true;
      setVerifyFailed(false);
      setReceipt({
        ok: true,
        text: "回执核验通过，正在继续观察网页并获取实时数据…",
      });
      commitVerifiedLogin(next);
      await onResume();
    } catch {
      setVerifyFailed(true);
      setReceipt({
        ok: false,
        text: "核验页面状态失败，已保持等待状态。请确认右侧页面已处理完成后重试。",
      });
    } finally {
      setChecking(false);
    }
  }

  const pageUrl = status?.url || view.browser.url;
  const host = hostFromUrl(pageUrl);
  const gateKind = resolveGateKind(status);
  const isHumanVerify = gateKind === "human_verify";
  const isAppRedirect = gateKind === "app_redirect";
  const isAmberGate = isHumanVerify || isAppRedirect;
  const isLoginGate = gateKind === "login_qr" || gateKind === "login_form";
  const showLoginModeSwitch = !isAmberGate;
  const isPasswordMode = showLoginModeSwitch && loginMode === "password";
  const hasQrPreview = Boolean(status?.qrScreenshot);
  const showingQr = !isPasswordMode && hasQrPreview && !showFullViewport;
  const activePreview = showingQr ? status?.qrScreenshot : status?.screenshot;
  const badgeState = receipt?.ok
    ? "verified"
    : status?.loginError || verifyFailed
      ? "error"
      : isAmberGate
        ? "amber"
        : isLoginGate
          ? "waiting"
          : "paused";
  const cardTone = badgeState === "amber" ? "amber" : undefined;
  const badgeLabel =
    badgeState === "verified"
      ? "已核验通过"
      : badgeState === "error"
        ? isAmberGate
          ? "核验未通过"
          : "登录未通过"
        : isHumanVerify
          ? "人机安全验证"
          : isAppRedirect
            ? "需关闭 App 弹窗"
            : isPasswordMode
              ? "等待账号密码登录"
              : gateKind === "login_qr"
                ? "等待扫码 / 登录"
                : gateKind === "login_form"
                  ? "等待账号登录"
                  : "等待人工处理";
  const cardIcon =
    badgeState === "verified" ? "check" : isHumanVerify ? "shield" : isAppRedirect ? "browser" : "lock";
  const cardTitle =
    badgeState === "verified"
      ? `已完成登录验证 · ${host}`
      : isHumanVerify
        ? "需要人机安全验证"
        : isAppRedirect
          ? "页面提示跳转 App"
          : isLoginGate || showLoginModeSwitch
            ? "需要平台登录验证"
            : "等待人工操作并核验";
  const cardDesc =
    badgeState === "verified"
      ? "已确认离开拦截页且无异常错误，Agent 正在接管页面并继续获取实时数据。"
      : isHumanVerify
        ? "当前页面触发了滑块、点选或 CAPTCHA 安全验证。请在右侧原生浏览器中手动完成验证（Agent 不会绕过或代为通过任何人机校验），完成后点击下方按钮核验并继续。"
        : isAppRedirect
          ? "页面弹出了引导跳转 App 的遮罩或下载提示。请在右侧原生浏览器中关闭弹窗、取消打开 App，或切换为网页版浏览后点击下方按钮继续。"
          : isPasswordMode
            ? "已切换为账号密码登录模式。请直接在右侧原生浏览器中输入账号、密码或短信验证码并提交，系统将自动检测登录状态并继续。"
            : gateKind === "login_qr" || hasQrPreview
              ? "可直接扫描下方实时二维码，或勾选下方切换为账号密码登录；扫码跳转后将自动检测回执并继续。"
              : "当前默认二维码登录模式。若页面未提供二维码，可勾选切换为账号密码登录并在右侧原生浏览器中完成登录。";
  const primaryActionLabel = checking
    ? "正在核验回执…"
    : isHumanVerify
      ? "已完成验证，核验并继续"
      : isAppRedirect
        ? "已关闭弹窗，核验并继续"
        : "我已完成登录，核验并继续";
  const securityCopy = isHumanVerify
    ? `滑块与验证码仅由你在右侧原生浏览器内手动完成，Agent 不会尝试绕过反爬验证；通过状态将保存至身份「${view.profile.name}」。`
    : isAppRedirect
      ? `请在右侧原生浏览器中关闭 App 跳转遮罩或切至网页视图，页面状态将保留在身份「${view.profile.name}」中。`
      : `密码与验证码仅在右侧原生浏览器内输入，不会在聊天框收集或发送给模型；登录状态将保存至身份「${view.profile.name}」。`;

  const passwordLiveStatusText =
    badgeState === "verified"
      ? `已核验通过（${host}）`
      : status?.loginError
        ? `检测到页面提示：${status.loginError}`
        : status?.hasPasswordInput
          ? "已检测到右侧页面的账号密码表单，等待你在右侧完成输入并登录"
          : status?.requiresLogin
            ? "当前仍在登录验证页，请在右侧原生浏览器完成登录"
            : "正在实时监测右侧浏览器登录状态…";

  return (
    <article
      className={inline ? "wb-handoff-card wb-handoff-card-inline" : "wb-handoff-card"}
      data-handoff-login={run.id}
      data-handoff-state={badgeState}
      data-login-state={badgeState}
      data-login-mode={loginMode}
      data-handoff-tone={cardTone}
      data-gate-kind={gateKind}
    >
      <div className="wb-handoff-head">
        <div className="wb-perm-head">
          <Icon name={cardIcon} />
          <strong>{cardTitle}</strong>
        </div>
        <div className="wb-handoff-badges">
          <span className="wb-handoff-host" title={pageUrl}>
            {host}
          </span>
          <span className="wb-handoff-pill" data-state={badgeState}>
            {badgeLabel}
          </span>
        </div>
      </div>

      {showLoginModeSwitch && badgeState !== "verified" && (
        <div className="wb-login-mode-bar">
          <span className="wb-login-mode-badge" data-mode={loginMode}>
            {loginMode === "qr" ? "当前：二维码登录" : "当前：账号密码登录"}
          </span>
          <label className="wb-login-mode-toggle">
            <input
              type="checkbox"
              checked={loginMode === "password"}
              onChange={(event) => {
                const nextMode: LoginMode = event.target.checked ? "password" : "qr";
                setLoginMode(nextMode);
                setShowFullViewport(nextMode === "password");
              }}
            />
            <span>切换到账号密码登录</span>
          </label>
        </div>
      )}

      <p className="wb-perm-desc">{cardDesc}</p>

      {isPasswordMode && badgeState !== "verified" && (
        <div className="wb-login-password-guide">
          <div className="wb-login-live-status" data-state={badgeState} role="status">
            <i className="wb-activity-dot" aria-hidden="true" />
            <span>{passwordLiveStatusText}</span>
          </div>
          <ol className="wb-login-password-steps">
            <li>在右侧原生浏览器窗口中填写账号、密码或短信验证码并点击登录。</li>
            <li>凭据仅保留在官方网页内，绝不在左侧聊天框输入或传输给模型。</li>
            <li>页面跳转成功后将自动核验并继续，也可点击下方按钮立即核验。</li>
          </ol>
        </div>
      )}

      {activePreview ? (
        <div
          className="wb-handoff-stage"
          data-mode={isPasswordMode ? "password" : showingQr ? "qr" : "viewport"}
        >
          {showingQr ? (
            <div className="wb-handoff-qr-frame">
              <img
                className="wb-handoff-qr-img"
                src={`data:${status?.mimeType ?? "image/jpeg"};base64,${activePreview}`}
                alt="当前登录二维码高清实时预览"
              />
            </div>
          ) : (
            <img
              className="wb-handoff-preview"
              src={`data:${status?.mimeType ?? "image/jpeg"};base64,${activePreview}`}
              alt="当前页面实时预览（密码框已脱敏遮挡）"
            />
          )}
          <div className="wb-handoff-stage-bar">
            <span className="wb-handoff-caption">
              {showingQr
                ? "高清二维码预览（前台自动刷新 · 密码框已遮挡）"
                : isPasswordMode
                  ? "右侧原生浏览器实时预览（密码框已脱敏遮挡 · 请直接在右侧输入）"
                  : !hasQrPreview && showLoginModeSwitch
                    ? "未检测到独立二维码，已显示完整页面预览（可勾选上方切换账号密码登录）"
                    : "实时页面画面（前台自动刷新 · 密码框已遮挡 · 不写入对话记录）"}
            </span>
            {!isPasswordMode && hasQrPreview && status?.screenshot && (
              <button
                type="button"
                className="wb-handoff-toggle-btn"
                onClick={() => setShowFullViewport((prev) => !prev)}
              >
                {showingQr ? "查看完整页面" : "切回高清二维码"}
              </button>
            )}
          </div>
        </div>
      ) : (
        loading && (
          <div className="wb-handoff-placeholder" role="status">
            {isPasswordMode ? "正在读取右侧浏览器登录状态…" : "正在获取当前页面实时二维码与状态…"}
          </div>
        )
      )}

      {receipt && (
        <p className="wb-handoff-receipt" data-ok={receipt.ok ? "true" : "false"} role="status">
          {receipt.text}
        </p>
      )}

      <p className="wb-handoff-security">{securityCopy}</p>

      <div className="wb-perm-actions">
        {canResume && (
          <button
            type="button"
            className="wb-btn-emerald"
            disabled={busy || checking}
            onClick={() => void verifyAndResume()}
          >
            {primaryActionLabel}
          </button>
        )}
        <button
          type="button"
          className="wb-btn-secondary"
          disabled={busy || checking}
          onClick={() => void refreshPreview()}
        >
          {isPasswordMode
            ? "刷新页面状态"
            : gateKind === "login_qr" || status?.hasQrCode || !isAmberGate
              ? "刷新二维码"
              : "刷新画面"}
        </button>
        {verifyFailed && canResume && (
          <button
            type="button"
            className="wb-btn-secondary"
            disabled={busy || checking}
            onClick={() => void onResume()}
          >
            跳过校验，直接继续
          </button>
        )}
      </div>
    </article>
  );
}

export const InlineLoginCard = HandoffLoginCard;

export function PermissionCards({
  view,
  command,
  inlineHandoff = false,
}: {
  view: ConversationView;
  command: WorkbenchCommandFn;
  inlineHandoff?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const ids = useRef(new Map<string, WorkbenchUuid>());
  const submit = useCallback(
    async (path: string, body: Record<string, unknown>) => {
      // Scope idempotency key to the current lease epoch and clear it once accepted
      // so a second handoff/resume cycle within the same run (e.g. JD -> Taobao -> PDD)
      // never replays an already-consumed commandId as a silent no-op.
      const key = JSON.stringify([path, body, view.lease.epoch]);
      const commandId = ids.current.get(key) ?? crypto.randomUUID();
      ids.current.set(key, commandId);
      setBusy(true);
      setError("");
      try {
        await command(path, view.conversation.id, {
          ...body,
          commandId,
          expectedVersion: view.conversation.version,
        });
        ids.current.delete(key);
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [command, view.conversation.id, view.conversation.version, view.lease.epoch],
  );
  const pendingApprovals = view.approvals.filter((p) => p.status === "pending");
  const unknownActions = view.actions.filter((a) => a.outcome === "unknown");
  const activeRun = view.runs.find((r) => ["running", "interrupting", "suspended"].includes(r.status));
  const handoffRun =
    activeRun?.status === "suspended" && activeRun.reason === "handoff" ? activeRun : undefined;
  const showHandoffCard = Boolean(handoffRun && !inlineHandoff);
  const manualActions =
    view.runs.at(-1)?.reason === "handoff"
      ? view.actions
          .filter((a) => a.runId === view.runs.at(-1)?.id && a.permission?.decision === "manual")
          .slice(-1)
      : [];

  if (
    !error &&
    !showHandoffCard &&
    pendingApprovals.length === 0 &&
    unknownActions.length === 0 &&
    manualActions.length === 0
  ) {
    return null;
  }

  return (
    <section className="wb-permissions" aria-label="操作权限">
      {error && (
        <p className="wb-alert-banner" role="alert">
          {error}
        </p>
      )}
      {showHandoffCard && handoffRun && (
        <HandoffLoginCard
          key={`${handoffRun.id}:${view.lease.epoch}`}
          view={view}
          run={handoffRun}
          busy={busy}
          onResume={() => submit(`/runs/${handoffRun.id}/commands`, { type: "resume" })}
        />
      )}
      {pendingApprovals.map((p) => {
        const a = view.actions.find((item) => item.id === p.actionId);
        if (!a?.binding) return null;
        return (
          <article key={p.id} data-approval={p.id}>
            <div className="wb-perm-head">
              <Icon name="shield" />
              <strong>{a.permission?.level} · 确认这一次操作</strong>
            </div>
            <p className="wb-perm-desc">
              该动作尚未执行。只需批准或拒绝，不需要接管浏览器；批准不会授予整个网站权限。
            </p>
            <div className="wb-perm-meta">
              <span>
                目标：{a.binding.label} · {a.binding.url}
              </span>
              <span>身份：{view.profile.name}</span>
            </div>
            <pre className="wb-perm-preview">{a.binding.preview || "无提交字段"}</pre>
            <p className="wb-perm-desc">
              {a.permission?.reason}。有效期至 {new Date(p.expiresAt).toLocaleTimeString()}
              ；页面或内容改变后授权失效。
            </p>
            <div className="wb-perm-actions">
              <button
                type="button"
                className="wb-btn-primary"
                disabled={busy}
                onClick={() =>
                  void submit(`/approvals/${p.id}/decision`, { digest: p.digest, decision: "approved" })
                }
              >
                批准原动作
              </button>
              <button
                type="button"
                className="wb-btn-danger"
                disabled={busy}
                onClick={() =>
                  void submit(`/approvals/${p.id}/decision`, { digest: p.digest, decision: "denied" })
                }
              >
                拒绝操作
              </button>
            </div>
          </article>
        );
      })}
      {unknownActions.map((a) => {
        const r = view.reconciliations.filter((item) => item.actionId === a.id).at(-1);
        const resolved = Boolean(r && r.conclusion !== "unknown");
        return (
          <article key={a.id} data-reconciliation={a.id} data-resolved={resolved ? "true" : undefined}>
            <div className="wb-perm-head">
              <Icon name={resolved ? "check" : "shield"} />
              <strong>
                {resolved ? "动作结果已核实" : "动作结果待核实"} · {a.binding?.label}
              </strong>
            </div>
            <p className="wb-perm-desc">
              {resolved
                ? "已保存人工核实结论，原动作不会自动重发。"
                : "动作已发出，但没有收到可靠回执。不会自动重发，请检查网页或由人工接管核实。"}
            </p>
            {r && (
              <div className="wb-perm-meta">
                <span>
                  {r.source === "human" ? "人工核实" : "系统记录"}：
                  {
                    { unknown: "仍待核实", occurred: "已确认发生", not_occurred: "已确认未发生" }[
                      r.conclusion
                    ]
                  }{" "}
                  · {r.evidence.join("；")}
                </span>
              </div>
            )}
            {!resolved && (
              <>
                <textarea
                  aria-label="核实依据"
                  placeholder="填写在网页中看到的结果或记录"
                  value={notes[a.id] ?? ""}
                  onChange={(e) => setNotes({ ...notes, [a.id]: e.target.value })}
                />
                <div className="wb-perm-actions">
                  {(
                    [
                      ["occurred", "已发生", "wb-btn-primary"],
                      ["not_occurred", "未发生", "wb-btn-secondary"],
                      ["unknown", "仍无法确定", "wb-btn-amber"],
                    ] as const
                  ).map(([conclusion, label, className]) => (
                    <button
                      key={conclusion}
                      type="button"
                      className={className}
                      disabled={busy || !notes[a.id]?.trim()}
                      onClick={() =>
                        void submit(`/actions/${a.id}/resolve`, { conclusion, evidence: notes[a.id] })
                      }
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </article>
        );
      })}
      {manualActions.map((a) => (
        <article key={`manual:${a.id}`} data-manual-action={a.id}>
          <div className="wb-perm-head">
            <Icon name="lock" />
            <strong>本任务中的人工限定操作 · {a.binding?.label}</strong>
          </div>
          <p className="wb-perm-desc">{a.permission?.reason}</p>
          <p className="wb-perm-desc">
            Agent 不会执行该动作。请在右侧官方页面处理，不要在聊天中发送密码、验证码或支付凭据。
          </p>
          <p className="wb-perm-desc">若已处理完成，请明确继续；其他暂停原因请查看对话中的最新提示。</p>
        </article>
      ))}
    </section>
  );
}
