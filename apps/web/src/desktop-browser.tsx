import { useEffect, useRef, useState } from "react";
import {
  type DesktopBounds,
  type DesktopBridge,
  type DesktopCommand,
  type DesktopState,
  HUMAN_TAKEOVER_AUTO_RESUME_IDLE_MS,
  sameDesktopBounds,
  shouldAutoResumeHumanTakeover,
} from "../../desktop/src/protocol.ts";
import { Icon, IconButton } from "./ui.tsx";

declare global {
  interface Window {
    desktopBrowser?: DesktopBridge;
  }
}
export function DesktopBrowser({
  runStatus,
  browserSession,
  onResumeAgent,
  canResumeAgent = false,
  controlBusy = false,
  autoResumeOnIdle = true,
  isLoginHandoff = false,
}: {
  runStatus?: "running" | "completed";
  browserSession?: { id: string; url: string | null; profileId?: string };
  onTakeover?: () => void;
  onResumeAgent?: () => void;
  canTakeover?: boolean;
  canResumeAgent?: boolean;
  controlBusy?: boolean;
  takeoverNotice?: string;
  autoResumeOnIdle?: boolean;
  isLoginHandoff?: boolean;
} = {}) {
  const bridge = window.desktopBrowser;
  const [state, setState] = useState<DesktopState | null>(null);
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const active = state?.tabs.find((tab) => tab.id === state.activeId);
  const url = active?.url ?? "";
  const browserId = browserSession?.id;
  const restoreUrl = browserSession?.url;
  const profileId = browserSession?.profileId;
  const idle = ["completed", "stopped", "failed"].includes(runStatus ?? "");
  const restoreUrlRef = useRef<string | null>(restoreUrl ?? null);
  restoreUrlRef.current = restoreUrl ?? null;
  const onResumeAgentRef = useRef(onResumeAgent);
  onResumeAgentRef.current = onResumeAgent;
  const lastResumedInputAtRef = useRef<number | null>(null);
  const resumedInTakeoverRef = useRef(false);
  const lastBrowserIdRef = useRef<string | undefined>(browserId);
  if (lastBrowserIdRef.current !== browserId) {
    lastBrowserIdRef.current = browserId;
    lastResumedInputAtRef.current = null;
    resumedInTakeoverRef.current = false;
  }
  const humanControlled = Boolean(state?.humanControlled);
  const lastUserInputAt = state?.lastUserInputAt ?? 0;
  const hasResumeHandler = Boolean(onResumeAgent);
  useEffect(() => {
    if (!humanControlled) {
      resumedInTakeoverRef.current = false;
    }
  }, [humanControlled]);
  useEffect(() => {
    if (
      !autoResumeOnIdle ||
      isLoginHandoff ||
      !humanControlled ||
      !canResumeAgent ||
      !hasResumeHandler ||
      controlBusy ||
      resumedInTakeoverRef.current ||
      lastUserInputAt <= 0
    ) {
      return;
    }
    if (lastResumedInputAtRef.current !== null && lastResumedInputAtRef.current >= lastUserInputAt) {
      return;
    }
    let timer = 0;
    const schedule = () => {
      const remainingMs = HUMAN_TAKEOVER_AUTO_RESUME_IDLE_MS - (Date.now() - lastUserInputAt);
      if (remainingMs > 0) {
        timer = window.setTimeout(schedule, remainingMs + 10);
        return;
      }
      if (
        !shouldAutoResumeHumanTakeover({
          autoResumeOnIdle,
          isLoginHandoff,
          humanControlled,
          canResumeAgent,
          controlBusy,
          lastUserInputAt,
          now: Date.now(),
          lastResumedInputAt: lastResumedInputAtRef.current,
          resumedInTakeover: resumedInTakeoverRef.current,
        })
      ) {
        return;
      }
      lastResumedInputAtRef.current = lastUserInputAt;
      resumedInTakeoverRef.current = true;
      onResumeAgentRef.current?.();
    };
    schedule();
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    autoResumeOnIdle,
    isLoginHandoff,
    humanControlled,
    canResumeAgent,
    hasResumeHandler,
    controlBusy,
    lastUserInputAt,
  ]);
  useEffect(() => {
    if (!bridge || !browserId || (!idle && !profileId)) return;
    void bridge
      .command({
        type: "focusSession",
        browserSessionId: browserId,
        url: restoreUrlRef.current,
        ...(profileId ? { profileId } : {}),
      })
      .then(setState)
      .catch(() => setError("当前浏览器由另一轮任务使用，结束后可返回此对话。"));
  }, [browserId, idle, profileId]);
  useEffect(() => {
    setAddress(url);
  }, [url]);
  useEffect(() => {
    if (!bridge) return;
    let disposed = false;
    let timer = 0;
    async function poll() {
      try {
        const next = await bridge?.state();
        if (!disposed && next) setState(next);
      } catch {
        if (!disposed) setError("桌面浏览器连接中断");
      } finally {
        if (!disposed)
          timer = window.setTimeout(() => {
            void poll();
          }, 500);
      }
    }
    void poll();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    const element = viewport.current;
    if (!element || !bridge) return;
    let lastSent: DesktopBounds | null = null;
    let frame = 0;
    const flush = () => {
      frame = 0;
      const rect = element.getBoundingClientRect();
      const visible =
        !document.querySelector('dialog[open], [data-browser-occlude="true"]') &&
        !document.hidden &&
        rect.width > 0 &&
        rect.height > 0;
      const next: DesktopBounds = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        visible,
      };
      if (sameDesktopBounds(lastSent, next)) return;
      lastSent = next;
      bridge.bounds(next);
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(flush);
    };
    const resize = new ResizeObserver(flush);
    resize.observe(element);
    const mutation = new MutationObserver(schedule);
    mutation.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "class", "data-browser-occlude"],
    });
    window.addEventListener("resize", flush);
    window.addEventListener("scroll", schedule, true);
    document.addEventListener("visibilitychange", flush);
    flush();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
      window.removeEventListener("resize", flush);
      window.removeEventListener("scroll", schedule, true);
      document.removeEventListener("visibilitychange", flush);
      bridge.bounds({ x: 0, y: 0, width: 1, height: 1, visible: false });
    };
  }, []);
  async function command(input: DesktopCommand) {
    if (!bridge || busy || (state?.agentOwned && !state.humanControlled)) return;
    setBusy(true);
    setError("");
    try {
      setState(await bridge.command(input));
    } catch (error) {
      setError(error instanceof Error ? error.message : "浏览器操作失败");
    } finally {
      setBusy(false);
    }
  }
  const disabled = !bridge || busy || Boolean(state?.agentOwned && !state.humanControlled);
  const tabsDisabled = disabled || Boolean(state?.agentOwned);
  return (
    <section className="desktop-browser" aria-label="Browser workspace">
      <div className="browser-tab-strip" role="tablist" aria-label="Browser tabs">
        {(
          state?.tabs ?? [{ id: 0, title: "Bing", url: "https://www.bing.com/", loading: false, error: null }]
        ).map((tab) => (
          <div key={tab.id} className={`browser-tab ${tab.id === state?.activeId ? "active" : ""}`}>
            <button
              type="button"
              role="tab"
              aria-selected={tab.id === state?.activeId}
              disabled={tabsDisabled}
              onClick={() => {
                void command({ type: "select", id: tab.id });
              }}
            >
              <Icon name="globe" />
              <span>{tab.loading ? "加载中…" : tab.title}</span>
            </button>
            <IconButton
              name="close"
              label={`Close tab ${tab.title}`}
              disabled={tabsDisabled}
              onClick={() => {
                void command({ type: "close", id: tab.id });
              }}
            />
          </div>
        ))}
        <IconButton
          name="plus"
          label="New browser tab"
          disabled={tabsDisabled}
          onClick={() => {
            void command({ type: "new" });
          }}
        />
      </div>
      <form
        className="browser-navigation"
        onSubmit={(event) => {
          event.preventDefault();
          void command({ type: "navigate", url: address });
        }}
      >
        <IconButton
          name="left"
          label="Back"
          disabled={disabled || !state?.canGoBack}
          onClick={() => {
            void command({ type: "back" });
          }}
        />
        <IconButton
          name="right"
          label="Forward"
          disabled={disabled || !state?.canGoForward}
          onClick={() => {
            void command({ type: "forward" });
          }}
        />
        <IconButton
          name="refresh"
          label="Reload page"
          disabled={disabled}
          onClick={() => {
            void command({ type: "reload" });
          }}
        />
        <IconButton
          name="browser"
          label="Open Bing"
          disabled={disabled}
          onClick={() => {
            void command({ type: "home" });
          }}
        />
        <label className="browser-omnibox">
          <Icon name="globe" />
          <input
            aria-label="Browser address"
            placeholder="搜索 Bing 或输入网址"
            value={address}
            onChange={(event) => setAddress(event.target.value)}
            disabled={disabled}
          />
        </label>
      </form>
      {(error || active?.error) && (
        <div role="alert" className="desktop-browser-error">
          {error || active?.error}
        </div>
      )}
      {active?.loading && !active.error && (
        <div className="desktop-browser-owner" role="status">
          正在加载网页资源… 页面就绪后继续。若持续空白，可暂停并接管检查。
        </div>
      )}
      {(state?.agentOwned || state?.humanControlled) && (
        <div
          className="desktop-browser-owner"
          data-control-mode={
            state.humanControlled
              ? "human"
              : state.controlMode === "paused"
                ? "paused"
                : state.controlMode === "quarantined"
                  ? "quarantined"
                  : runStatus === "running"
                    ? "agent"
                    : "idle"
          }
        >
          <span className="desktop-owner-text">
            {state.humanControlled
              ? isLoginHandoff
                ? "请直接在右侧网页完成登录/验证 · 验证通过后将自动继续"
                : "已检测到人工操作 · 完成后稍候片刻或发送消息，Agent 将自动恢复观察"
              : state.controlMode === "paused"
                ? "已暂停自动操作 · 直接点击网页即可自动接管"
                : state.controlMode === "quarantined"
                  ? "浏览器操作结果待核实 · 页面已保留，点击网页可查看现场"
                  : runStatus === "running"
                    ? "Agent 正在操作网页 · 直接点击网页即可自动接管"
                    : "Agent 未在执行 · 当前浏览器由任务保留"}
          </span>
        </div>
      )}
      <div className="desktop-browser-viewport" ref={viewport}>
        {!bridge && (
          <div className="browser-empty">
            <Icon name="browser" />
            <p>发送任务后，网页会在这里打开。</p>
          </div>
        )}
      </div>
    </section>
  );
}
