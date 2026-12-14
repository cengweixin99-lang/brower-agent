import type {
  Conversation,
  ConversationView,
  Profile,
  RunControl,
  TaskContract,
} from "@pba/contracts/workbench";
import { type CSSProperties, type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { DesktopBrowser } from "../desktop-browser.tsx";
import { Icon, type IconName } from "../ui.tsx";
import { CostCards } from "./costs.tsx";
import { PermissionCards } from "./permissions.tsx";
import { type DefaultTaskKind, SettingsDialog, type SettingsTab } from "./settings.tsx";
import { StreamingReply } from "./streaming.tsx";
import "../desktop-browser.css";
import "./workbench.css";

class ApiError extends Error {
  readonly code: string;
  constructor(code: string, traceId?: string) {
    super(`${code}${traceId ? ` · Trace ID: ${traceId}` : ""}`);
    this.code = code;
  }
}

async function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/workbench-api${path}`, {
    signal: signal ?? AbortSignal.timeout(10000),
    ...(body === undefined
      ? {}
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const value = (await response.json()) as { error?: string };
    const traceId = response.headers.get("x-pba-trace-id");
    throw new ApiError(
      value.error ?? "连接失败",
      traceId && /^[a-f0-9-]{36}$/i.test(traceId) ? traceId : undefined,
    );
  }
  return (await response.json()) as T;
}

const meta = (version = 0) => ({ commandId: crypto.randomUUID(), expectedVersion: version });

async function command(
  path: string,
  conversationId: string,
  body: ReturnType<typeof meta> & Record<string, unknown>,
) {
  try {
    return await api(path, body);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "version_conflict") throw error;
    const fresh = await api<ConversationView>(`/conversations/${conversationId}`);
    // A version conflict explicitly means not accepted. Retry the same command
    // once against the current snapshot; ambiguous network failures keep its ID.
    return api(path, { ...body, expectedVersion: fresh.conversation.version });
  }
}

const REAL_STARTERS: { icon: IconName; label: string; prompt: string }[] = [
  {
    icon: "search",
    label: "搜索并整理最新技术资料",
    prompt: "在必应搜索 Node.js 24 的主要新特性，打开两篇官方或权威文章并整理成结构化要点。",
  },
  {
    icon: "compare",
    label: "打开公开网页并提炼要点",
    prompt: "打开 https://example.com 读取页面内容并总结核心信息，完成后保留网页。",
  },
  {
    icon: "form",
    label: "只读核查表单字段",
    prompt: "先查看当前网页上的表单结构和必填项，列出需要我补充的信息，不要提交。",
  },
];

const MOCK_STARTERS: { icon: IconName; label: string; prompt: string }[] = [
  { icon: "spark", label: "三轮聊天进度与证据演示", prompt: "三轮聊天" },
  { icon: "lock", label: "模拟登录并填写草稿", prompt: "模拟登录，填写草稿 Alpha" },
  { icon: "article", label: "读取当前页面草稿", prompt: "读取草稿" },
];

const CONTROL_STYLE: Record<
  Extract<RunControl, "resume" | "stop">,
  { label: string; className: string; icon: IconName }
> = {
  resume: { label: "继续执行", className: "wb-btn-emerald", icon: "arrow" },
  stop: { label: "停止本轮", className: "wb-btn-danger", icon: "square" },
};

export function WorkbenchApp() {
  const [model, setModel] = useState<{ mode: string; name: string } | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profileId, setProfileId] = useState("");
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selected, setSelected] = useState(location.hash.slice(1) === "new" ? "" : location.hash.slice(1));
  const [view, setView] = useState<ConversationView | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const draft = drafts[selected] ?? "";
  const setDraft = (text: string) => setDrafts((old) => ({ ...old, [selected]: text }));
  const [error, setError] = useState("");
  const [defaultTaskKind, setDefaultTaskKind] = useState<DefaultTaskKind>(() => {
    try {
      const saved = localStorage.getItem("pba.defaultTaskKind");
      if (saved === "auto" || saved === "inspect_form" || saved === "fill_form") return saved;
    } catch {
      // Ignore storage access failures in restricted environments.
    }
    return "auto";
  });
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [connectionNotice, setConnectionNotice] = useState("正在加载身份和对话…");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [chatWidth, setChatWidth] = useState(440);
  const [resizing, setResizing] = useState(false);
  const [copiedRunId, setCopiedRunId] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [autoTakeoverNotice, setAutoTakeoverNotice] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [renamingId, setRenamingId] = useState("");
  const [renameDraft, setRenameDraft] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("model");
  const [needsModelSetup, setNeedsModelSetup] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const renameCommitRef = useRef(false);
  const messagesRef = useRef<HTMLDivElement>(null);
  const pinnedToBottom = useRef(true);
  const takeoverInFlight = useRef(false);
  const takeoverHandler = useRef<(sessionId: string) => void>(() => {});
  const listRevision = useRef(0);
  const pending = useRef<{
    conversationId: string;
    text: string;
    body: ReturnType<typeof meta> & { text: string; task?: TaskContract };
  } | null>(null);

  const run = view?.runs.at(-1);
  const active =
    view?.runs.find((r) => ["running", "interrupting", "suspended"].includes(r.status)) ??
    view?.runs.find((r) => r.status === "queued");
  const awaitingInput =
    active?.reason === "input" &&
    (active.status === "suspended" || (active.status === "interrupting" && active.control === "pause"));
  const displayRun = active ?? run;
  const canAutoResumeOnSend = Boolean(
    active?.status === "suspended" &&
      (active.reason === "handoff" || active.reason === "paused") &&
      view?.allowedCommands.includes("resume"),
  );
  const resumeShownInBrowser = Boolean(window.desktopBrowser && view?.lease.state === "human");

  const refreshList = useCallback(async (signal?: AbortSignal) => {
    const revision = ++listRevision.current;
    const [p, c, health] = await Promise.all([
      api<Profile[]>("/profiles", undefined, signal),
      api<Conversation[]>("/conversations", undefined, signal),
      api<{ mode: string; name: string }>("/healthz", undefined, signal),
    ]);
    if (signal?.aborted || revision !== listRevision.current) return;
    setProfiles(p);
    setProfileId((old) => (p.some((profile) => profile.id === old) ? old : (p[0]?.id ?? "")));
    setConversations(c);
    setModel(health);
    setConnected(true);
    setConnectionNotice("");
  }, []);

  useEffect(() => {
    const lifetime = new AbortController();
    let timer = 0;
    let failures = 0;
    const poll = async () => {
      try {
        await refreshList(AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]));
        failures = 0;
      } catch {
        if (lifetime.signal.aborted) return;
        failures++;
        setConnected(false);
        setConnectionNotice("服务连接中，正在自动重试；已有身份和登录态不会被清除。");
      }
      if (!lifetime.signal.aborted)
        timer = window.setTimeout(
          () => {
            void poll();
          },
          failures ? Math.min(5000, 500 * 2 ** Math.min(failures - 1, 4)) : 5000,
        );
    };
    void poll();
    return () => {
      lifetime.abort();
      clearTimeout(timer);
    };
  }, [refreshList]);

  useEffect(() => {
    if (!selected) {
      setView(null);
      return;
    }
    let disposed = false;
    let timer = 0;
    setView(null);
    setAutoTakeoverNotice("");
    pinnedToBottom.current = true;
    setShowScrollBottom(false);
    const poll = async () => {
      try {
        const next = await api<ConversationView>(`/conversations/${selected}`);
        if (!disposed)
          setView((old) =>
            old?.conversation.id === next.conversation.id &&
            old.conversation.version > next.conversation.version
              ? old
              : next,
          );
      } catch (e) {
        if (!disposed) setError(String(e));
      } finally {
        if (!disposed)
          timer = window.setTimeout(() => {
            void poll();
          }, 400);
      }
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [selected]);

  // Keep chat scrolled to bottom while user is following live output.
  const pendingApprovalKey = view?.approvals
    .filter((a) => a.status === "pending")
    .map((a) => a.id)
    .join(",");
  const scrollSignal = `${view?.conversation.id ?? ""}:${view?.messages.length ?? 0}:${view?.actions.length ?? 0}:${pendingApprovalKey ?? ""}:${displayRun?.status ?? ""}:${displayRun?.reason ?? ""}:${displayRun?.steps ?? 0}`;
  useEffect(() => {
    const el = messagesRef.current;
    if (!el || !pinnedToBottom.current || !scrollSignal) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollSignal]);

  function onMessagesScroll() {
    const el = messagesRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottom.current = distance < 48;
    setShowScrollBottom(distance > 140);
  }

  function scrollToBottom() {
    const el = messagesRef.current;
    if (!el) return;
    pinnedToBottom.current = true;
    setShowScrollBottom(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  function startResize(startX: number) {
    const initial = chatWidth;
    setResizing(true);
    const onMove = (event: PointerEvent) => {
      const maxWidth = Math.max(360, Math.min(720, window.innerWidth - (sidebarOpen ? 680 : 440)));
      const next = Math.max(340, Math.min(maxWidth, initial + (event.clientX - startX)));
      setChatWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function select(id: string) {
    location.hash = id;
    setSelected(id);
    setError("");
  }

  async function saveRename(conv: Conversation) {
    if (renameCommitRef.current) return;
    renameCommitRef.current = true;
    const nextTitle = renameDraft.trim();
    setRenamingId("");
    if (!nextTitle || nextTitle === conv.title) {
      renameCommitRef.current = false;
      return;
    }
    setBusy(true);
    setError("");
    try {
      await command(`/conversations/${conv.id}/rename`, conv.id, {
        ...meta(conv.version),
        title: nextTitle,
      });
      await refreshList();
      if (selected === conv.id) {
        const fresh = await api<ConversationView>(`/conversations/${conv.id}`);
        setView(fresh);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
      renameCommitRef.current = false;
    }
  }

  async function archiveConv(conv: Conversation) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await command(`/conversations/${conv.id}/archive`, conv.id, {
        ...meta(conv.version),
        archived: true,
      });
      const remaining = conversations.filter((item) => !item.archived && item.id !== conv.id);
      await refreshList();
      if (selected === conv.id) {
        const nextId = remaining[0]?.id ?? "";
        location.hash = nextId || "new";
        setSelected(nextId);
        if (!nextId) setView(null);
      }
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === "active_run_cannot_archive"
          ? "该对话仍有未结束的任务，请先停止本轮后再归档。"
          : String(e),
      );
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    if (!connected || busy) return;
    setBusy(true);
    setError("");
    try {
      let profile = profileId;
      if (!profile) profile = (await api<{ id: string }>("/profiles", { ...meta(), name: "默认身份" })).id;
      const c = await api<{ id: string }>("/conversations", {
        ...meta(),
        profileId: profile,
        title: `对话 ${conversations.length + 1}`,
      });
      await refreshList();
      select(c.id);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function newProfile() {
    if (!connected || busy) return;
    setBusy(true);
    try {
      const p = await api<{ id: string }>("/profiles", {
        ...meta(),
        name: `独立身份 ${profiles.length + 1}`,
      });
      await refreshList();
      setProfileId(p.id);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    if (!view || !draft.trim() || busy) return;
    setBusy(true);
    setError("");
    pinnedToBottom.current = true;
    const autoResumeRunId = canAutoResumeOnSend && active ? active.id : null;
    try {
      if (pending.current?.conversationId !== selected || pending.current.text !== draft)
        pending.current = {
          conversationId: selected,
          text: draft,
          body: {
            ...meta(view.conversation.version),
            text: draft,
            ...(!active && defaultTaskKind !== "auto"
              ? {
                  task: {
                    version: 1 as const,
                    kind: defaultTaskKind,
                    source: "explicit" as const,
                    requiredFields: [],
                    forbidSubmission: defaultTaskKind !== "general",
                  },
                }
              : {}),
          },
        };
      const wasFirstMessage = view.messages.length === 0;
      await command(`/conversations/${selected}/messages`, selected, pending.current.body);
      pending.current = null;
      setDraft("");
      let next = await api<ConversationView>(`/conversations/${selected}`);
      if (autoResumeRunId && next.allowedCommands.includes("resume")) {
        await command(`/runs/${autoResumeRunId}/commands`, selected, {
          ...meta(next.conversation.version),
          type: "resume",
        });
        setAutoTakeoverNotice("");
        next = await api<ConversationView>(`/conversations/${selected}`);
      }
      setView((old) =>
        old?.conversation.id === selected && old.conversation.version <= next.conversation.version
          ? next
          : old,
      );
      if (wasFirstMessage || next.conversation.title !== view.conversation.title) void refreshList();
    } catch (e) {
      if (e instanceof ApiError && e.code === "version_conflict") {
        // The server explicitly rejected this command. A later user retry may
        // use the refreshed version; uncertain network outcomes keep its ID.
        pending.current = null;
        setError("任务状态已更新，消息尚未发送。请稍后点击发送重试。");
        return;
      }
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function control(type: RunControl) {
    if (!view || !active) return;
    setBusy(true);
    try {
      await command(`/runs/${active.id}/commands`, selected, { ...meta(view.conversation.version), type });
      if (type !== "handoff") setAutoTakeoverNotice("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  async function extendBudgetAndResume() {
    if (!view || !active || busy) return;
    setBusy(true);
    setError("");
    try {
      const cost = view.costs.find((c) => c.runId === active.id);
      const additionalMicros = cost?.currency === "TOKENS" ? 100_000 : 1_000_000;
      await command(`/runs/${active.id}/budget`, selected, {
        ...meta(view.conversation.version),
        additionalMicros,
        additionalRequests: 20,
      });
      const fresh = await api<ConversationView>(`/conversations/${selected}`);
      if (fresh.allowedCommands.includes("resume")) {
        await command(`/runs/${active.id}/commands`, selected, {
          ...meta(fresh.conversation.version),
          type: "resume",
        });
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  takeoverHandler.current = (sessionId: string) => {
    if (
      !view ||
      !active ||
      busy ||
      takeoverInFlight.current ||
      view.browser.id !== sessionId ||
      !view.allowedCommands.includes("handoff")
    )
      return;
    takeoverInFlight.current = true;
    setAutoTakeoverNotice(
      "检测到你操作了网页，已自动切换为人工控制 · 完成后点击「继续执行」或在左侧发消息即可",
    );
    void control("handoff").finally(() => {
      takeoverInFlight.current = false;
    });
  };

  useEffect(() => {
    return window.desktopBrowser?.onTakeoverRequest?.((sessionId) => {
      takeoverHandler.current(sessionId);
    });
  }, []);

  useEffect(() => {
    if (active?.reason !== "handoff" && active?.control !== "handoff") setAutoTakeoverNotice("");
  }, [active?.reason, active?.control]);

  async function copyRunId(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedRunId(true);
      window.setTimeout(() => setCopiedRunId(false), 1600);
    } catch {
      // Clipboard may be unavailable in headless environments.
    }
  }

  function handleComposerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    if (!view || busy || !draft.trim() || !view.allowedCommands.includes("message")) return;
    event.preventDefault();
    void send();
  }

  const statusText =
    active?.status === "running" && active.modelRecovery?.retryAt
      ? `模型连接中断，正在自动恢复（第 ${active.modelRecovery.consecutive}/2 次）…`
      : active?.status === "running" && view?.contextState?.phase === "compacting"
        ? "正在整理上下文…"
        : active?.status === "suspended"
          ? active.reason === "budget"
            ? "本轮额度不足，执行已暂停"
            : active.reason === "no_progress"
              ? "暂无进展，执行已暂停"
              : active.reason === "input"
                ? "等待补充信息"
                : active.reason === "handoff"
                  ? "人工接管中"
                  : active.reason === "model_error"
                    ? "模型服务暂不可用，可继续重试"
                    : active.reason === "context"
                      ? "上下文整理暂停，可重试"
                      : active.reason === "paused"
                        ? "已暂停"
                        : active.reason === "approval"
                          ? "等待操作审批"
                          : active.reason === "uncertain_action"
                            ? "等待核实结果"
                            : active.reason === "session_lost"
                              ? "浏览器连接断开"
                              : "等待处理"
          : active?.status === "interrupting"
            ? awaitingInput
              ? "正在暂停，等待补充信息…"
              : "正在交接控制权…"
            : ({
                "": "空闲",
                interrupting: "正在交接控制权",
                suspended: "等待处理",
                running: "执行中",
                queued: "等待执行",
                completed: "本轮完成",
                failed: "本轮未完成",
                stopped: "已停止",
              }[active?.status ?? run?.status ?? ""] ?? "空闲");

  function updateDefaultTaskKind(kind: DefaultTaskKind) {
    setDefaultTaskKind(kind);
    try {
      localStorage.setItem("pba.defaultTaskKind", kind);
    } catch {
      // Ignore storage access failures.
    }
  }

  function openSettings(tab: SettingsTab = "model") {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }

  const checkModelSetup = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch("/workbench-api/settings", {
        signal: signal ?? AbortSignal.timeout(5000),
      });
      if (!response.ok) return;
      const data = (await response.json()) as { mode?: string; keyConfigured?: boolean };
      if (signal?.aborted) return;
      setNeedsModelSetup(data.mode === "pi" && data.keyConfigured === false);
    } catch {
      // Silently ignore when settings endpoint is unavailable.
    }
  }, []);

  useEffect(() => {
    if (!connected || model?.mode !== "pi") {
      setNeedsModelSetup(false);
      return;
    }
    const controller = new AbortController();
    void checkModelSetup(controller.signal);
    return () => controller.abort();
  }, [connected, model?.mode, checkModelSetup]);

  const activeProfileName = profiles.find((p) => p.id === profileId)?.name ?? "默认身份";
  const showOnboarding = model?.mode === "pi" && needsModelSetup && !onboardingDismissed;
  const onboardingCard = showOnboarding ? (
    <section className="wb-onboarding-card" aria-label="首次使用配置引导" data-onboarding="true">
      <div className="wb-onboarding-head">
        <span className="wb-onboarding-title">
          <Icon name="spark" className="wb-onboarding-icon" />
          <strong>完成 3 步配置，开启真实网页浏览</strong>
        </span>
        <button
          type="button"
          className="wb-alert-dismiss"
          aria-label="暂时收起引导"
          onClick={() => setOnboardingDismissed(true)}
        >
          ×
        </button>
      </div>
      <p className="wb-onboarding-desc">
        检测到尚未配置模型 API Key。配置仅保存于本机（支持系统钥匙串加密），不会写入对话历史或 Git。
      </p>
      <ol className="wb-onboarding-steps">
        <li>
          <span className="wb-onboarding-num">1</span>
          <span>配置模型 Key</span>
        </li>
        <li>
          <span className="wb-onboarding-num">2</span>
          <span>一键测通</span>
        </li>
        <li>
          <span className="wb-onboarding-num">3</span>
          <span>开始浏览任务</span>
        </li>
      </ol>
      <div className="wb-onboarding-actions">
        <button type="button" className="wb-btn-primary" onClick={() => openSettings("model")}>
          立即配置模型
        </button>
        <button type="button" className="wb-btn-secondary" onClick={() => setOnboardingDismissed(true)}>
          稍后再说
        </button>
      </div>
    </section>
  ) : null;
  const visibleConversations = conversations.filter((c) => !c.archived);
  const filteredConversations = searchQuery.trim()
    ? visibleConversations.filter((c) => c.title.toLowerCase().includes(searchQuery.trim().toLowerCase()))
    : visibleConversations;
  const starters = model?.mode === "pi" ? REAL_STARTERS : MOCK_STARTERS;
  const workbenchStyle = { "--chat-width": `${chatWidth}px` } as CSSProperties;

  return (
    <main
      className="workbench"
      style={workbenchStyle}
      data-sidebar={sidebarOpen ? "open" : "collapsed"}
      data-resizing={resizing ? "true" : undefined}
    >
      <aside aria-label="对话与设置">
        <div className="wb-brand">
          <div className="wb-brand-mark">
            <span className="wb-logo" aria-hidden="true">
              <Icon name="spark" />
            </span>
            <div className="wb-brand-text">
              <strong>Browse Agent</strong>
              <span className="wb-model-pill" title={model?.name ?? "连接中"}>
                <i className="wb-conn-dot" data-connected={connected ? "true" : "false"} />
                {model?.mode === "pi" ? `真实模型 · ${model.name}` : (model?.name ?? "连接中")}
              </span>
            </div>
          </div>
        </div>

        <button
          type="button"
          className="wb-btn-primary wb-new-chat-btn"
          disabled={busy || !connected}
          onClick={() => {
            void create();
          }}
        >
          <Icon name="plus" />
          新对话
        </button>

        {connectionNotice && (
          <p className="wb-conn-banner" role="status">
            {connectionNotice}
          </p>
        )}

        <div className="wb-nav-section">
          <div className="wb-nav-heading">
            <span>对话列表</span>
            <span>{visibleConversations.length}</span>
          </div>
          {visibleConversations.length > 0 && (
            <input
              type="search"
              className="wb-nav-search"
              aria-label="搜索历史对话"
              placeholder="搜索对话…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          )}
          {visibleConversations.length === 0 ? (
            <p className="wb-nav-empty">暂无对话，点击上方新建开始</p>
          ) : filteredConversations.length === 0 ? (
            <p className="wb-nav-empty">没有匹配的对话</p>
          ) : (
            <nav aria-label="历史对话">
              {filteredConversations.map((c) =>
                renamingId === c.id ? (
                  <form
                    key={c.id}
                    className="wb-nav-rename-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void saveRename(c);
                    }}
                  >
                    <input
                      type="text"
                      aria-label="重命名对话"
                      value={renameDraft}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={() => void saveRename(c)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setRenamingId("");
                      }}
                    />
                  </form>
                ) : (
                  <div key={c.id} className="wb-nav-row" data-active={selected === c.id ? "true" : undefined}>
                    <button
                      type="button"
                      className="wb-nav-item"
                      aria-current={selected === c.id ? "page" : undefined}
                      onClick={() => select(c.id)}
                    >
                      <Icon name="browser" />
                      <span className="wb-nav-title">{c.title}</span>
                    </button>
                    <div className="wb-nav-row-actions">
                      <button
                        type="button"
                        className="wb-nav-icon-btn"
                        aria-label={`重命名 ${c.title}`}
                        title="重命名"
                        disabled={busy}
                        onClick={() => {
                          renameCommitRef.current = false;
                          setRenamingId(c.id);
                          setRenameDraft(c.title);
                        }}
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="wb-nav-icon-btn"
                        aria-label={`归档 ${c.title}`}
                        title="归档对话"
                        disabled={busy}
                        onClick={() => void archiveConv(c)}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ),
              )}
            </nav>
          )}
        </div>

        <div className="wb-sidebar-footer">
          <button
            type="button"
            className="wb-sidebar-settings-entry"
            aria-label="打开设置"
            title="打开设置（模型、浏览器身份与运行偏好）"
            onClick={() => openSettings("model")}
          >
            <span className="wb-sidebar-settings-icon" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="8" cy="8" r="2.4" stroke="currentColor" strokeWidth="1.35" />
                <path
                  d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.06 1.06M11.34 11.34l1.06 1.06M12.4 3.6l-1.06 1.06M4.66 11.34L3.6 12.4"
                  stroke="currentColor"
                  strokeWidth="1.35"
                  strokeLinecap="round"
                />
              </svg>
            </span>
            <span className="wb-sidebar-settings-meta">
              <strong>设置与偏好</strong>
              <small>{activeProfileName}</small>
            </span>
            <span className="wb-sidebar-settings-chevron" aria-hidden="true">
              ›
            </span>
          </button>
        </div>
      </aside>

      <section className="workbench-chat" data-conversation-id={view?.conversation.id}>
        <header>
          <div className="wb-header-left">
            <button
              type="button"
              className="wb-sidebar-toggle"
              aria-label={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
              title={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
              onClick={() => setSidebarOpen((open) => !open)}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect
                  x="1.75"
                  y="2.5"
                  width="12.5"
                  height="11"
                  rx="2"
                  stroke="currentColor"
                  strokeWidth="1.35"
                />
                <path d="M5.75 2.5V13.5" stroke="currentColor" strokeWidth="1.35" />
              </svg>
            </button>
            <strong className="wb-chat-title">{view?.conversation.title ?? "持续对话工作台"}</strong>
          </div>
          <span
            className="wb-status-pill"
            data-status={active?.status ?? run?.status ?? "idle"}
            data-reason={active?.reason ?? undefined}
          >
            {statusText}
          </span>
        </header>

        {(view || displayRun) && (
          <div className="wb-meta-bar">
            <div className="wb-meta-chips">
              {view && (
                <button
                  type="button"
                  className="wb-meta-chip wb-meta-chip-btn"
                  title="同一身份的对话共享登录 Cookie，点击管理浏览器身份"
                  onClick={() => openSettings("profiles")}
                >
                  <Icon name="lock" />
                  {view.profile.name}
                </button>
              )}
              {active?.task?.source === "explicit" && (
                <span className="wb-scope-pill">
                  本轮范围：
                  {active.task.kind === "inspect_form"
                    ? "只读查看表单"
                    : active.task.kind === "fill_form"
                      ? "填写并核对"
                      : active.task.kind === "apply_job"
                        ? "简历投递，需核对岗位回执"
                        : "按需求执行"}
                  {active.task.forbidSubmission ? " · 禁止提交" : ""}
                </span>
              )}
            </div>
            {displayRun && (
              <button
                type="button"
                className="wb-run-id-btn"
                title="点击复制；使用 pnpm diagnose --run <Run ID> 查看链路"
                onClick={() => void copyRunId(displayRun.id)}
              >
                <small>
                  Run ID: {displayRun.id}
                  {copiedRunId ? " · 已复制" : ""}
                </small>
              </button>
            )}
          </div>
        )}

        {error && (
          <div className="wb-alert-banner" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="wb-alert-dismiss"
              aria-label="关闭错误提示"
              onClick={() => setError("")}
            >
              ×
            </button>
          </div>
        )}

        {view?.browser.notice &&
          (view.browser.recovery === "reconnecting" ||
            active?.status === "suspended" ||
            active?.status === "interrupting") && (
            <p className="wb-alert-banner" role="status" data-browser-recovery={view.browser.recovery}>
              {view.browser.notice}
            </p>
          )}

        {active?.status === "queued" && view?.blockingConversation && (
          <div
            className="wb-alert-banner wb-queue-banner"
            role="status"
            data-blocking-state={view.blockingConversation.state}
          >
            <span>
              {view.blockingConversation.state === "human"
                ? `当前任务正在排队：对话「${view.blockingConversation.title}」正处于人工接管中，请先结束接管或停止该轮后再开始。`
                : view.blockingConversation.state === "quarantined"
                  ? `当前任务正在排队：对话「${view.blockingConversation.title}」有待核实的操作，请先完成核实后再开始。`
                  : `当前任务正在排队：对话「${view.blockingConversation.title}」正在使用桌面浏览器，完成后将自动开始。`}
            </span>
            <button
              type="button"
              className="wb-queue-jump"
              onClick={() => {
                if (view.blockingConversation) select(view.blockingConversation.id);
              }}
            >
              前往处理
            </button>
          </div>
        )}

        {!view ? (
          <div className="wb-empty-state">
            {onboardingCard}
            <span className="wb-empty-icon" aria-hidden="true">
              <Icon name="spark" />
            </span>
            <h2>持续对话式浏览器工作台</h2>
            <p>
              新建对话开始。每个对话保留独立网页与标签页，共享 Profile
              可复用登录态；执行结束、暂停或停止后仍保留现场。
            </p>
          </div>
        ) : (
          <>
            <div className="workbench-messages" ref={messagesRef} onScroll={onMessagesScroll}>
              {view.messages.length === 0 && view.runs.length === 0 && (
                <div className="wb-empty-state">
                  {onboardingCard}
                  <span className="wb-empty-icon" aria-hidden="true">
                    <Icon name="research" />
                  </span>
                  <h2>想让我帮你操作什么网页？</h2>
                  <p>
                    当前使用身份「{view.profile.name}
                    」。执行中随时可发消息调整方向，敏感操作会先请你确认。
                  </p>
                  <div className="wb-starters">
                    {starters.map((starter) => (
                      <button
                        key={starter.label}
                        type="button"
                        className="wb-starter-chip"
                        onClick={() => setDraft(starter.prompt)}
                      >
                        <Icon name={starter.icon} />
                        <span>{starter.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <StreamingReply key={`replies:${view.conversation.id}`} view={view} />

              {view.progress
                .filter((p) => p.turns.length > 0)
                .map((p) => {
                  const verified = p.turns.filter((t) => t.status === "verified").length;
                  const pct = Math.round((verified / p.turns.length) * 100);
                  return (
                    <section
                      key={p.id}
                      className="wb-card"
                      aria-label="对话任务进度"
                      data-progress-run={p.runId}
                    >
                      <div className="wb-card-header">
                        <span className="wb-card-title">
                          <Icon name="check" />
                          <strong>
                            已核实 {verified}/{p.turns.length} 轮
                          </strong>
                        </span>
                        <small>{pct}%</small>
                      </div>
                      <div className="wb-meter" aria-hidden="true">
                        <div
                          className="wb-meter-fill"
                          data-tone={verified === p.turns.length ? "emerald" : undefined}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <ol className="wb-turn-list">
                        {p.turns.map((t, i) => (
                          <li key={t.id} className="wb-turn-item" data-turn-status={t.status}>
                            <i className="wb-turn-dot" aria-hidden="true" />
                            <span>
                              第 {i + 1} 轮：
                              {t.status === "verified"
                                ? "已发送 · 已收到完整回复"
                                : t.status === "sent"
                                  ? "已发送 · 等待完整回复"
                                  : t.status === "sending"
                                    ? "已操作发送 · 待核实页面"
                                    : "待发送"}
                            </span>
                          </li>
                        ))}
                      </ol>
                      {p.warning && (
                        <p className="wb-status-note" role="status">
                          {p.warning}
                        </p>
                      )}
                    </section>
                  );
                })}

              {active &&
                view.progress
                  .filter((p) => p.runId === active.id && !p.turns.length && (p.warning || p.advice))
                  .map((p) => (
                    <p key={p.id} className="wb-status-note" role="status">
                      {p.warning || p.advice}
                    </p>
                  ))}

              {displayRun?.formState &&
                (() => {
                  const form = displayRun.formState;
                  const verifiedFields = form.fields.filter((f) => f.status === "verified").length;
                  const fieldPct = form.fields.length
                    ? Math.round((verifiedFields / form.fields.length) * 100)
                    : 0;
                  return (
                    <section className="wb-card" aria-label="简历任务进度">
                      <div className="wb-card-header">
                        <span className="wb-card-title">
                          <Icon name="form" />
                          <strong>
                            {
                              {
                                application_setup_required: "待确认岗位与投递信息",
                                filling: "正在填写",
                                filled: "字段已核对，尚未提交",
                                attachments_pending: "等待附件确认",
                                ready_to_submit: "填写与附件已核对，等待提交",
                                submission_pending: "提交结果待核对",
                                submitted: "已取得投递回执",
                              }[form.stage]
                            }
                          </strong>
                        </span>
                        <small>
                          字段已核对 {verifiedFields}/{form.fields.length}
                        </small>
                      </div>
                      <div className="wb-meter" aria-hidden="true">
                        <div
                          className="wb-meter-fill"
                          data-tone={form.stage === "submitted" ? "emerald" : undefined}
                          style={{ width: `${fieldPct}%` }}
                        />
                      </div>
                      {form.attachments.length > 0 && (
                        <p className="wb-perm-desc">
                          附件已确认 {form.attachments.filter((f) => f.accepted).length}/
                          {form.attachments.length}
                        </p>
                      )}
                      {form.fields.some((f) => f.status !== "verified") && (
                        <ul className="wb-form-tags">
                          {form.fields
                            .filter((f) => f.status !== "verified")
                            .slice(0, 8)
                            .map((f) => (
                              <li key={f.field}>
                                {f.field}：{f.reason ?? "待核对"}
                              </li>
                            ))}
                        </ul>
                      )}
                      {form.submission && (
                        <p className="wb-receipt-banner">
                          岗位：{form.submission.jobId} · 回执：{form.submission.reference}
                        </p>
                      )}
                    </section>
                  );
                })()}

              <CostCards costs={view.costs} />
              {active?.status === "suspended" && active.reason === "budget" && (
                <section className="wb-card wb-budget-card" aria-label="额度追加">
                  <div className="wb-card-header">
                    <span className="wb-card-title">
                      <Icon name="clock" />
                      <strong>本轮额度已达上限，执行已暂停</strong>
                    </span>
                  </div>
                  <p className="wb-perm-desc">
                    当前网页和已完成步骤均已保留。如需继续完成剩余工作，可显式追加本轮额度并立即继续。
                  </p>
                  <div className="wb-perm-actions">
                    <button
                      type="button"
                      className="wb-btn-primary"
                      disabled={busy}
                      onClick={() => {
                        void extendBudgetAndResume();
                      }}
                    >
                      追加额度并继续（+20 次请求）
                    </button>
                  </div>
                </section>
              )}
              <PermissionCards key={`permissions:${view.conversation.id}`} view={view} command={command} />
            </div>

            {showScrollBottom && (
              <button type="button" className="wb-scroll-bottom" onClick={scrollToBottom}>
                <Icon name="down" />
                回到底部
              </button>
            )}

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <div className="wb-composer-box">
                <textarea
                  aria-label="发送需求"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder={
                    awaitingInput
                      ? "补充上面问题所需的非敏感信息，发送后继续原任务"
                      : model?.mode === "pi"
                        ? "描述你的需求；执行中也可以追加消息调整方向（Enter 发送）"
                        : "演示：三轮聊天；模拟登录，填写草稿 A；读取草稿"
                  }
                />
              </div>
              {(awaitingInput || canAutoResumeOnSend || active) && (
                <div className="wb-composer-hint">
                  <small>
                    {awaitingInput
                      ? "请补充上面问题所需的信息；发送后继续原任务，无需接管浏览器。不要发送密码、验证码或支付凭据。"
                      : canAutoResumeOnSend
                        ? "你正在接管/暂停中 · 直接发送消息会自动交还给 Agent 并继续执行。"
                        : active?.status === "suspended" ||
                            (active?.status === "interrupting" && active.control !== "steer")
                          ? "消息会保存；完成上方确认或核实后再继续执行。"
                          : "发送消息可随时调整方向；直接点击右侧网页可自动接管。"}
                  </small>
                </div>
              )}
              <div className="wb-composer-bar">
                <button
                  type="button"
                  className="wb-perm-pill"
                  data-mode={defaultTaskKind}
                  title="点击配置安全与操作权限策略"
                  onClick={() => openSettings("security")}
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path
                      d="M8 1.6 13.2 3.7v4.1c0 3.3-2.2 5.6-5.2 6.6-3-1-5.2-3.3-5.2-6.6V3.7L8 1.6Z"
                      stroke="currentColor"
                      strokeWidth="1.45"
                      strokeLinejoin="round"
                    />
                  </svg>
                  <span>
                    {defaultTaskKind === "inspect_form"
                      ? "严格只读"
                      : defaultTaskKind === "fill_form"
                        ? "禁止提交"
                        : "智能审批"}
                  </span>
                </button>
                <div className="wb-composer-actions">
                  {!resumeShownInBrowser &&
                    active?.reason !== "budget" &&
                    view.allowedCommands.includes("resume") && (
                      <button
                        type="button"
                        className={CONTROL_STYLE.resume.className}
                        disabled={busy}
                        onClick={() => {
                          void control("resume");
                        }}
                      >
                        <Icon name={CONTROL_STYLE.resume.icon} />
                        {CONTROL_STYLE.resume.label}
                      </button>
                    )}
                  {view.allowedCommands.includes("stop") && (
                    <button
                      type="button"
                      className={CONTROL_STYLE.stop.className}
                      disabled={busy}
                      onClick={() => {
                        void control("stop");
                      }}
                    >
                      <Icon name={CONTROL_STYLE.stop.icon} />
                      {CONTROL_STYLE.stop.label}
                    </button>
                  )}
                  <button
                    type="submit"
                    className="wb-btn-primary"
                    disabled={busy || !draft.trim() || !view.allowedCommands.includes("message")}
                  >
                    <Icon name="arrow" />
                    {awaitingInput ? "补充并继续" : "发送"}
                  </button>
                </div>
              </div>
            </form>
          </>
        )}
      </section>

      <hr
        className="workbench-resizer"
        aria-orientation="vertical"
        aria-label="调整对话与网页宽度"
        onPointerDown={(event) => {
          event.preventDefault();
          startResize(event.clientX);
        }}
        onDoubleClick={() => setChatWidth(440)}
      />

      <section className="workbench-page">
        {view ? (
          <DesktopBrowser
            key={view.browser.id}
            runStatus={active?.status === "running" ? "running" : "completed"}
            browserSession={{ id: view.browser.id, url: view.browser.url, profileId: view.profile.id }}
            canTakeover={Boolean(active && view.allowedCommands.includes("handoff"))}
            canResumeAgent={Boolean(active && view.allowedCommands.includes("resume"))}
            controlBusy={busy}
            takeoverNotice={autoTakeoverNotice}
            onTakeover={() => {
              void control("handoff");
            }}
            onResumeAgent={() => {
              void control("resume");
            }}
          />
        ) : (
          <div className="wb-page-empty">
            <Icon name="browser" />
            <p>选择或新建对话以查看对应的原生浏览器工作区</p>
          </div>
        )}
      </section>
      <SettingsDialog
        open={settingsOpen}
        initialTab={settingsTab}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => {
          void refreshList();
          void checkModelSetup();
        }}
        profiles={profiles}
        profileId={profileId}
        onSelectProfile={setProfileId}
        onCreateProfile={() => {
          void newProfile();
        }}
        defaultTaskKind={defaultTaskKind}
        onChangeDefaultTaskKind={updateDefaultTaskKind}
        connected={connected}
        busy={busy}
      />
    </main>
  );
}
