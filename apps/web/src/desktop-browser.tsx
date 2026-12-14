import { useEffect, useRef, useState } from "react";
import type { DesktopBridge, DesktopCommand, DesktopState } from "../../desktop/src/protocol.ts";
import { Icon, IconButton } from "./ui.tsx";

declare global {
  interface Window {
    desktopBrowser?: DesktopBridge;
  }
}
export function DesktopBrowser({
  runStatus,
  browserSession,
  onTakeover,
  onResumeAgent,
  canTakeover = false,
  canResumeAgent = false,
  controlBusy = false,
  takeoverNotice = "",
}: {
  runStatus?: "running" | "completed";
  browserSession?: { id: string; url: string | null; profileId?: string };
  onTakeover?: () => void;
  onResumeAgent?: () => void;
  canTakeover?: boolean;
  canResumeAgent?: boolean;
  controlBusy?: boolean;
  takeoverNotice?: string;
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
  useEffect(() => {
    if (!bridge || !browserId || (!idle && !profileId)) return;
    void bridge
      .command({
        type: "focusSession",
        browserSessionId: browserId,
        url: restoreUrl ?? null,
        ...(profileId ? { profileId } : {}),
      })
      .then(setState)
      .catch(() => setError("当前浏览器由另一轮任务使用，结束后可返回此对话。"));
  }, [browserId, idle, restoreUrl, profileId]);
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
    const update = () => {
      const rect = element.getBoundingClientRect();
      const visible =
        !document.querySelector("dialog[open]") && !document.hidden && rect.width > 0 && rect.height > 0;
      bridge.bounds({ x: rect.x, y: rect.y, width: rect.width, height: rect.height, visible });
    };
    const resize = new ResizeObserver(update);
    resize.observe(element);
    const mutation = new MutationObserver(update);
    mutation.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["open", "class"],
    });
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      resize.disconnect();
      mutation.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      document.removeEventListener("visibilitychange", update);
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
              ? takeoverNotice ||
                "你正在控制网页 · 完成后点击右侧继续或在左侧发消息交还给 Agent · 密码和验证码不要发到对话中"
              : state.controlMode === "paused"
                ? "已暂停自动操作 · 直接点击网页即可接管"
                : state.controlMode === "quarantined"
                  ? "浏览器操作结果待核实 · 页面已保留，点击网页可查看现场"
                  : runStatus === "running"
                    ? "Agent 正在操作此标签页 · 直接点击网页即可随时接管"
                    : "Agent 未在执行 · 当前浏览器由任务保留"}
          </span>
          {state.humanControlled && canResumeAgent && onResumeAgent && (
            <button
              type="button"
              className="desktop-owner-btn desktop-owner-resume"
              disabled={controlBusy}
              onClick={onResumeAgent}
            >
              继续执行
            </button>
          )}
          {!state.humanControlled && canTakeover && onTakeover && (
            <button type="button" className="desktop-owner-btn" disabled={controlBusy} onClick={onTakeover}>
              接管网页
            </button>
          )}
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
