import type { CommandMeta, ConversationView, Run } from "@pba/contracts/workbench";
import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../ui.tsx";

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
  withImage = true,
  signal?: AbortSignal,
): Promise<HandoffStatusSnapshot | null> {
  const response = await fetch(
    `/workbench-api/conversations/${encodeURIComponent(conversationId)}/handoff-status${withImage ? "" : "?image=0"}`,
    { signal: signal ?? AbortSignal.timeout(8000) },
  );
  if (!response.ok) return null;
  return (await response.json()) as HandoffStatusSnapshot;
}

function HandoffLoginCard({
  view,
  run,
  busy,
  onResume,
}: {
  view: ConversationView;
  run: Run;
  busy: boolean;
  onResume: () => Promise<void>;
}) {
  const [status, setStatus] = useState<HandoffStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [showFullViewport, setShowFullViewport] = useState(false);
  const [receipt, setReceipt] = useState<{ ok: boolean; text: string } | null>(null);
  const [verifyFailed, setVerifyFailed] = useState(false);
  const sawLoginWallRef = useRef(false);
  const initialLoginUrlRef = useRef("");
  const autoResumedRef = useRef(false);
  const canResume = view.allowedCommands.includes("resume");
  const canResumeRef = useRef(canResume);
  canResumeRef.current = canResume;
  const onResumeRef = useRef(onResume);
  onResumeRef.current = onResume;

  const applySnapshot = useCallback((next: HandoffStatusSnapshot) => {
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
      void onResumeRef.current();
    }
  }, []);

  useEffect(() => {
    sawLoginWallRef.current = false;
    initialLoginUrlRef.current = "";
    autoResumedRef.current = false;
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
        const next = await fetchHandoffStatus(view.conversation.id, true, controller.signal);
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
  }, [applySnapshot, view.conversation.id]);

  async function refreshPreview() {
    setChecking(true);
    try {
      const next = await fetchHandoffStatus(view.conversation.id, true);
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
      const next = await fetchHandoffStatus(view.conversation.id, true);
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
  const hasQrPreview = Boolean(status?.qrScreenshot);
  const showingQr = hasQrPreview && !showFullViewport;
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
            : gateKind === "login_qr"
              ? "等待扫码 / 登录"
              : gateKind === "login_form"
                ? "等待账号登录"
                : "等待人工处理";
  const cardIcon =
    badgeState === "verified" ? "check" : isHumanVerify ? "shield" : isAppRedirect ? "browser" : "lock";
  const cardTitle =
    badgeState === "verified"
      ? "页面验证已通过"
      : isHumanVerify
        ? "需要人机安全验证"
        : isAppRedirect
          ? "页面提示跳转 App"
          : isLoginGate
            ? "需要平台登录验证"
            : "等待人工操作并核验";
  const cardDesc =
    badgeState === "verified"
      ? "已确认离开拦截页且无异常错误，Agent 正在接管页面并继续获取实时数据。"
      : isHumanVerify
        ? "当前页面触发了滑块、点选或 CAPTCHA 安全验证。请在右侧原生浏览器中手动完成验证（Agent 不会绕过或代为通过任何人机校验），完成后点击下方按钮核验并继续。"
        : isAppRedirect
          ? "页面弹出了引导跳转 App 的遮罩或下载提示。请在右侧原生浏览器中关闭弹窗、取消打开 App，或切换为网页版浏览后点击下方按钮继续。"
          : gateKind === "login_qr"
            ? "可直接扫描下方实时二维码，或在右侧原生浏览器中完成账号密码 / 短信验证；扫码跳转后将自动检测回执并继续。"
            : gateKind === "login_form"
              ? "请在右侧原生浏览器中完成账号登录或安全验证，提交后点击下方按钮核验登录回执；若未通过将继续停留在登录状态。"
              : "已暂停等待你处理当前页面。完成后点击核验并继续，Agent 会重新观察最新页面状态。";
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
      : `密码与验证码仅在右侧原生浏览器内输入，不会发送给模型；登录状态将保存至身份「${view.profile.name}」。`;

  return (
    <article
      className="wb-handoff-card"
      data-handoff-login={run.id}
      data-handoff-state={badgeState}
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

      <p className="wb-perm-desc">{cardDesc}</p>

      {activePreview ? (
        <div className="wb-handoff-stage" data-mode={showingQr ? "qr" : "viewport"}>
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
                : "实时页面画面（前台自动刷新 · 密码框已遮挡 · 不写入对话记录）"}
            </span>
            {hasQrPreview && status?.screenshot && (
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
            正在获取当前页面实时二维码与状态…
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
          {gateKind === "login_qr" || status?.hasQrCode ? "刷新二维码" : "刷新画面"}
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

export function PermissionCards({
  view,
  command,
}: {
  view: ConversationView;
  command(
    path: string,
    conversationId: string,
    body: CommandMeta & Record<string, unknown>,
  ): Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const ids = useRef(new Map<string, string>());
  const submit = useCallback(
    async (path: string, body: Record<string, unknown>) => {
      const key = JSON.stringify([path, body]);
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
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [command, view.conversation.id, view.conversation.version],
  );
  const pendingApprovals = view.approvals.filter((p) => p.status === "pending");
  const unknownActions = view.actions.filter((a) => a.outcome === "unknown");
  const activeRun = view.runs.find((r) => ["running", "interrupting", "suspended"].includes(r.status));
  const handoffRun =
    activeRun?.status === "suspended" && activeRun.reason === "handoff" ? activeRun : undefined;
  const manualActions =
    view.runs.at(-1)?.reason === "handoff"
      ? view.actions
          .filter((a) => a.runId === view.runs.at(-1)?.id && a.permission?.decision === "manual")
          .slice(-1)
      : [];

  if (
    !error &&
    !handoffRun &&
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
      {handoffRun && (
        <HandoffLoginCard
          key={handoffRun.id}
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
