import {
  type Conversation,
  type ConversationAttachment,
  type ConversationView,
  MAX_ATTACHMENT_BYTES,
  type Profile,
  type Run,
  type RunControl,
  type RunStatus,
  type ScheduledTask,
  type ScheduledTaskListResponse,
  type SessionFilesResponse,
  type TaskContract,
  type WorkspaceDir,
  type WorkspaceFileEntry,
  type WorkspaceTreeNode,
  type WorkspaceTreeResponse,
} from "@pba/contracts/workbench";
import {
  type ChangeEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { DesktopBrowser } from "../desktop-browser.tsx";
import { Icon, type IconName } from "../ui.tsx";
import { CostCards, computeBudgetExtensionPlan } from "./costs.tsx";
import { PermissionCards } from "./permissions.tsx";
import { SchedulerDialog } from "./scheduler-dialog.tsx";
import { type DefaultTaskKind, SettingsDialog, type SettingsTab } from "./settings.tsx";
import { type SessionFilesEntryState, SidebarTree } from "./sidebar-tree.tsx";
import { StreamingReply } from "./streaming.tsx";
import { classifyFileBadge, formatFileSize } from "./workspace-panel.tsx";
import "../desktop-browser.css";
import "./workbench.css";

const WORKSPACE_STORAGE_KEY = "pba.workspaceId";

function loadSavedWorkspaceId(): string {
  try {
    return localStorage.getItem(WORKSPACE_STORAGE_KEY)?.trim() ?? "";
  } catch {
    return "";
  }
}

function saveWorkspaceId(workspaceId: string): void {
  try {
    if (workspaceId) {
      localStorage.setItem(WORKSPACE_STORAGE_KEY, workspaceId);
    } else {
      localStorage.removeItem(WORKSPACE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access failures in restricted environments.
  }
}

let activeWorkspaceHeaderId = loadSavedWorkspaceId();

function setActiveWorkspaceHeaderId(workspaceId: string): void {
  activeWorkspaceHeaderId = workspaceId;
}

async function readFileAsBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, traceId?: string) {
    super(`${code}${traceId ? ` · Trace ID: ${traceId}` : ""}`);
    this.code = code;
    this.status = status;
  }
}

async function api<T>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method?: "GET" | "POST" | "PATCH" | "DELETE",
  workspaceIdOverride?: string,
): Promise<T> {
  const headers: Record<string, string> = {};
  const effectiveWorkspaceId = workspaceIdOverride ?? activeWorkspaceHeaderId;
  if (effectiveWorkspaceId) {
    headers["x-pba-workspace-id"] = effectiveWorkspaceId;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const resolvedMethod = method ?? (body === undefined ? "GET" : "POST");
  const response = await fetch(`/workbench-api${path}`, {
    method: resolvedMethod,
    headers,
    signal: signal ?? AbortSignal.timeout(15000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const value = (await response.json().catch(() => ({}))) as { error?: string };
    const traceId = response.headers.get("x-pba-trace-id");
    throw new ApiError(
      value.error ?? `HTTP ${response.status}`,
      response.status,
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
  workspaceIdOverride?: string,
) {
  try {
    return await api(path, body, undefined, "POST", workspaceIdOverride);
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "version_conflict") throw error;
    const fresh = await api<ConversationView>(
      `/conversations/${conversationId}`,
      undefined,
      undefined,
      "GET",
      workspaceIdOverride,
    );
    // A version conflict explicitly means not accepted. Retry the same command
    // once against the current snapshot; ambiguous network failures keep its ID.
    return api(
      path,
      { ...body, expectedVersion: fresh.conversation.version },
      undefined,
      "POST",
      workspaceIdOverride,
    );
  }
}

function useViewportLayout(): { isDrawerMode: boolean; isNarrowMode: boolean } {
  const [layout, setLayout] = useState(() => {
    if (typeof window === "undefined") return { isDrawerMode: false, isNarrowMode: false };
    return {
      isDrawerMode: window.innerWidth <= 960,
      isNarrowMode: window.innerWidth <= 768,
    };
  });

  useEffect(() => {
    const drawerMq = window.matchMedia("(max-width: 960px)");
    const narrowMq = window.matchMedia("(max-width: 768px)");
    const sync = () => {
      setLayout({
        isDrawerMode: drawerMq.matches,
        isNarrowMode: narrowMq.matches,
      });
    };
    sync();
    drawerMq.addEventListener("change", sync);
    narrowMq.addEventListener("change", sync);
    return () => {
      drawerMq.removeEventListener("change", sync);
      narrowMq.removeEventListener("change", sync);
    };
  }, []);

  return layout;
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

interface DesktopNotificationPayload {
  title: string;
  body: string;
  conversationId?: string;
}

interface DesktopNotificationBridge {
  notify?: (payload: DesktopNotificationPayload) => Promise<boolean> | undefined;
  onFocusConversation?: (listener: (conversationId: string) => void) => (() => void) | undefined;
}

function getDesktopNotificationBridge(): DesktopNotificationBridge | null {
  const raw: unknown = window.desktopBrowser;
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<DesktopNotificationBridge>;
  const notify = typeof candidate.notify === "function" ? candidate.notify.bind(raw) : undefined;
  const onFocusConversation =
    typeof candidate.onFocusConversation === "function" ? candidate.onFocusConversation.bind(raw) : undefined;
  if (!notify && !onFocusConversation) return null;
  return {
    ...(notify ? { notify } : {}),
    ...(onFocusConversation ? { onFocusConversation } : {}),
  };
}

function truncateNotificationText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

function buildRunNotification(
  conversationTitle: string,
  run: Run,
  conversationId: string,
): DesktopNotificationPayload {
  const label = truncateNotificationText(conversationTitle || "当前对话", 36);
  if (run.status === "completed") {
    const summary = truncateNotificationText(run.summary || "", 120);
    return {
      title: "任务已完成",
      body: truncateNotificationText(
        summary ? `「${label}」${summary}` : `「${label}」本轮任务已完成，点击查看结果。`,
        200,
      ),
      conversationId,
    };
  }
  if (run.reason === "approval") {
    return {
      title: "等待操作审批",
      body: truncateNotificationText(`「${label}」有敏感操作需要你确认，点击返回审批。`, 200),
      conversationId,
    };
  }
  return {
    title: "需要人工接管",
    body: truncateNotificationText(`「${label}」等待你完成登录、验证或人工操作，点击前往处理。`, 200),
    conversationId,
  };
}

export function WorkbenchApp() {
  const { isDrawerMode, isNarrowMode } = useViewportLayout();
  const [model, setModel] = useState<{ mode: string; name: string } | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceTreeNode[]>([]);
  const [workspacesLoaded, setWorkspacesLoaded] = useState(false);
  const [workspacesError, setWorkspacesError] = useState("");
  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState("");
  const [workspaceId, setWorkspaceId] = useState<string>(() => activeWorkspaceHeaderId);
  const [sessionFilesByConv, setSessionFilesByConv] = useState<Record<string, SessionFilesEntryState>>({});
  const [deletingFilePath, setDeletingFilePath] = useState("");
  const [scheduledTasks, setScheduledTasks] = useState<ScheduledTask[]>([]);
  const [schedulerOpen, setSchedulerOpen] = useState(false);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profileId, setProfileId] = useState("");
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
  const [uploadingCount, setUploadingCount] = useState(0);
  const [removingAttachmentId, setRemovingAttachmentId] = useState("");
  const [isDragOver, setIsDragOver] = useState(false);
  const [connected, setConnected] = useState(false);
  const [connectionNotice, setConnectionNotice] = useState("正在加载身份和对话…");
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth > 960,
  );
  const [narrowPane, setNarrowPane] = useState<"chat" | "browser">("chat");
  const [chatWidth, setChatWidth] = useState(420);
  const [resizing, setResizing] = useState(false);
  const [copiedRunId, setCopiedRunId] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [autoTakeoverNotice, setAutoTakeoverNotice] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("model");
  const [settingsMaxRequests, setSettingsMaxRequests] = useState<number>(60);
  const [needsModelSetup, setNeedsModelSetup] = useState(false);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const messagesRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pinnedToBottom = useRef(true);
  const takeoverInFlight = useRef(false);
  const takeoverHandler = useRef<(sessionId: string) => void>(() => {});
  const runStatusesRef = useRef(new Map<string, RunStatus>());
  const bgConvStatusesRef = useRef(new Map<string, string>());
  const notifiedRunEventsRef = useRef(new Set<string>());
  const hasActiveConversationRef = useRef(false);
  const workspacesRef = useRef<WorkspaceTreeNode[]>([]);
  workspacesRef.current = workspaces;
  const listRevision = useRef(0);
  const sessionFilesRevisionsRef = useRef(new Map<string, number>());
  const pending = useRef<{
    conversationId: string;
    text: string;
    body: ReturnType<typeof meta> & { text: string; task?: TaskContract };
  } | null>(null);

  // Auto-close overlay sidebar when entering compact/narrow viewport.
  const prevDrawerModeRef = useRef(isDrawerMode);
  useEffect(() => {
    if (isDrawerMode && !prevDrawerModeRef.current) {
      setSidebarOpen(false);
    }
    prevDrawerModeRef.current = isDrawerMode;
  }, [isDrawerMode]);

  // Ensure macOS Electron BaseWindow restores native firstResponder / IME to uiView
  // whenever an editable input or textarea in the UI receives focus or is clicked.
  useEffect(() => {
    const focusUi = window.desktopBrowser?.focusUi;
    if (!focusUi) return;
    const isEditable = (target: EventTarget | null): boolean =>
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement && target.isContentEditable);
    const onFocusIn = (event: FocusEvent) => {
      if (isEditable(event.target)) focusUi();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (isEditable(event.target)) focusUi();
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);

  // Escape key dismisses overlay sidebar drawer unless already handled (e.g. context menu / inline input).
  useEffect(() => {
    if (!isDrawerMode || !sidebarOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        setSidebarOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isDrawerMode, sidebarOpen]);

  const allConversations: Conversation[] = workspaces.flatMap((ws) => ws.conversations);
  const run = view?.runs.at(-1);
  const active =
    view?.runs.find((r) => ["running", "interrupting", "suspended"].includes(r.status)) ??
    view?.runs.find((r) => r.status === "queued");
  const awaitingInput =
    active?.reason === "input" &&
    (active.status === "suspended" || (active.status === "interrupting" && active.control === "pause"));
  const displayRun = active ?? run;
  const activeBudgetCost = active ? view?.costs.find((c) => c.runId === active.id) : undefined;
  const latestBudgetNotice = active
    ? (view?.messages.findLast((m) => m.runId === active.id && m.role === "assistant")?.text ?? "")
    : "";
  const budgetPlan = computeBudgetExtensionPlan(activeBudgetCost, settingsMaxRequests, latestBudgetNotice);
  const needsBudgetExtension = Boolean(
    active?.status === "suspended" &&
      (active.reason === "budget" || (budgetPlan.exhausted && active.reason === "paused")),
  );
  const canAutoResumeOnSend = Boolean(
    active?.status === "suspended" &&
      !needsBudgetExtension &&
      (active.reason === "handoff" ||
        active.reason === "paused" ||
        active.reason === "no_progress" ||
        active.reason === "model_error" ||
        active.reason === "context") &&
      view?.allowedCommands.includes("resume"),
  );
  const isLoginHandoff = Boolean(
    active?.status === "suspended" && active.reason === "handoff" && !autoTakeoverNotice,
  );
  const activeWorkspace =
    workspaces.find((ws) => ws.id === workspaceId) ??
    workspaces.find((ws) => ws.isDefault) ??
    workspaces[0] ??
    null;

  const loadSessionFiles = useCallback(
    async (targetWorkspaceId: string, conversationId: string, signal?: AbortSignal) => {
      if (!targetWorkspaceId || !conversationId) return;
      const nextRev = (sessionFilesRevisionsRef.current.get(conversationId) ?? 0) + 1;
      sessionFilesRevisionsRef.current.set(conversationId, nextRev);
      setSessionFilesByConv((prev) => {
        const existing = prev[conversationId];
        return {
          ...prev,
          [conversationId]: {
            loading: true,
            files: existing?.files ?? [],
            ...(existing?.sessionRootPath ? { sessionRootPath: existing.sessionRootPath } : {}),
          },
        };
      });
      try {
        let result: { files: WorkspaceFileEntry[]; sessionRootPath?: string };
        try {
          result = await api<SessionFilesResponse>(
            `/conversations/${encodeURIComponent(conversationId)}/files`,
            undefined,
            signal,
            "GET",
            targetWorkspaceId,
          );
        } catch (err) {
          if (!(err instanceof ApiError) || err.status !== 404) throw err;
          const legacy = await api<{ workspace: WorkspaceDir; files: WorkspaceFileEntry[] }>(
            `/workspaces/${encodeURIComponent(targetWorkspaceId)}/files`,
            undefined,
            signal,
            "GET",
            targetWorkspaceId,
          );
          result = { files: legacy.files, sessionRootPath: legacy.workspace.rootPath };
        }
        if (signal?.aborted || sessionFilesRevisionsRef.current.get(conversationId) !== nextRev) return;
        setSessionFilesByConv((prev) => ({
          ...prev,
          [conversationId]: {
            loading: false,
            files: result.files,
            ...(result.sessionRootPath ? { sessionRootPath: result.sessionRootPath } : {}),
          },
        }));
      } catch {
        if (signal?.aborted || sessionFilesRevisionsRef.current.get(conversationId) !== nextRev) return;
        setSessionFilesByConv((prev) => {
          const existing = prev[conversationId];
          return {
            ...prev,
            [conversationId]: {
              loading: false,
              files: existing?.files ?? [],
              ...(existing?.sessionRootPath ? { sessionRootPath: existing.sessionRootPath } : {}),
            },
          };
        });
      }
    },
    [],
  );

  const refreshList = useCallback(async (signal?: AbortSignal) => {
    const revision = ++listRevision.current;
    let resolvedWorkspaceId = activeWorkspaceHeaderId;
    let tree: WorkspaceTreeResponse | null = null;
    try {
      tree = await api<WorkspaceTreeResponse>("/workspaces/tree?archived=all", undefined, signal);
    } catch (treeError) {
      if (signal?.aborted || revision !== listRevision.current) return;
      // Fallback for an older running API process that hasn't restarted yet (404 on /workspaces/tree)
      // or transient tree failure: synthesize tree from legacy /workspaces + /conversations + /profiles.
      try {
        const wsList = await api<{ workspaces: WorkspaceDir[]; defaultWorkspaceId: string }>(
          "/workspaces",
          undefined,
          signal,
        );
        if (signal?.aborted || revision !== listRevision.current) return;
        const nodes = await Promise.all(
          wsList.workspaces.map(async (ws): Promise<WorkspaceTreeNode> => {
            const [convs, wsProfiles] = await Promise.all([
              api<Conversation[]>("/conversations", undefined, signal, "GET", ws.id).catch(() => []),
              api<Profile[]>("/profiles", undefined, signal, "GET", ws.id).catch(() => []),
            ]);
            return {
              ...ws,
              conversations: convs,
              defaultProfileId: wsProfiles[0]?.id ?? null,
            };
          }),
        );
        if (signal?.aborted || revision !== listRevision.current) return;
        tree = { defaultWorkspaceId: wsList.defaultWorkspaceId, workspaces: nodes };
      } catch (fallbackError) {
        if (signal?.aborted || revision !== listRevision.current) return;
        const detail =
          fallbackError instanceof Error
            ? fallbackError.message
            : treeError instanceof Error
              ? treeError.message
              : "加载工作区失败";
        setWorkspacesError(detail);
        setWorkspacesLoaded(true);
      }
    }

    if (tree) {
      if (signal?.aborted || revision !== listRevision.current) return;
      setWorkspaces(tree.workspaces);
      setDefaultWorkspaceId(tree.defaultWorkspaceId);
      setWorkspacesLoaded(true);
      setWorkspacesError("");
      const validIds = new Set(tree.workspaces.map((ws) => ws.id));
      const hashConvId = location.hash.slice(1);
      const ownerOfHash =
        hashConvId && hashConvId !== "new"
          ? tree.workspaces.find((ws) => ws.conversations.some((c) => c.id === hashConvId))
          : undefined;
      if (ownerOfHash && ownerOfHash.id !== resolvedWorkspaceId) {
        resolvedWorkspaceId = ownerOfHash.id;
        setActiveWorkspaceHeaderId(resolvedWorkspaceId);
        saveWorkspaceId(resolvedWorkspaceId);
        setWorkspaceId(resolvedWorkspaceId);
      } else if (!resolvedWorkspaceId || !validIds.has(resolvedWorkspaceId)) {
        resolvedWorkspaceId = tree.defaultWorkspaceId || tree.workspaces[0]?.id || "";
        setActiveWorkspaceHeaderId(resolvedWorkspaceId);
        saveWorkspaceId(resolvedWorkspaceId);
        setWorkspaceId(resolvedWorkspaceId);
      }
    }

    const [p, health, schedules] = await Promise.all([
      api<Profile[]>("/profiles", undefined, signal, "GET", resolvedWorkspaceId),
      api<{ mode: string; name: string }>("/healthz", undefined, signal),
      api<ScheduledTaskListResponse>("/scheduled-tasks?scope=all", undefined, signal).catch(() => null),
    ]);
    if (signal?.aborted || revision !== listRevision.current) return;
    setProfiles(p);
    setProfileId((old) => (p.some((profile) => profile.id === old) ? old : (p[0]?.id ?? "")));
    setModel(health);
    if (schedules) {
      setScheduledTasks(schedules.tasks);
    }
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
          failures
            ? Math.min(5000, 500 * 2 ** Math.min(failures - 1, 4))
            : hasActiveConversationRef.current
              ? 2000
              : 5000,
        );
    };
    void poll();
    return () => {
      lifetime.abort();
      clearTimeout(timer);
    };
  }, [refreshList]);

  useEffect(() => {
    if (!connected || !selected || !workspaceId) return;
    const controller = new AbortController();
    void loadSessionFiles(workspaceId, selected, controller.signal);
    return () => controller.abort();
  }, [connected, selected, workspaceId, loadSessionFiles]);

  useEffect(() => {
    if (!selected) {
      setView(null);
      return;
    }
    let disposed = false;
    let timer = 0;
    const pollWorkspaceId = workspaceId || activeWorkspaceHeaderId;
    setView((old) => (old?.conversation.id === selected ? old : null));
    setAutoTakeoverNotice("");
    pinnedToBottom.current = true;
    setShowScrollBottom(false);
    const poll = async () => {
      try {
        const next = await api<ConversationView>(
          `/conversations/${selected}`,
          undefined,
          undefined,
          "GET",
          pollWorkspaceId,
        );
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
  }, [selected, workspaceId]);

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
    if (isNarrowMode) return;
    const initial = chatWidth;
    setResizing(true);
    const onMove = (event: PointerEvent) => {
      const reservedSide = !isDrawerMode && sidebarOpen ? (window.innerWidth <= 1280 ? 220 : 236) : 0;
      const minBrowser = window.innerWidth <= 1280 ? 320 : 360;
      const maxWidth = Math.max(300, Math.min(720, window.innerWidth - reservedSide - minBrowser - 5));
      const next = Math.max(280, Math.min(maxWidth, initial + (event.clientX - startX)));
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

  const selectSession = useCallback(
    (targetWorkspaceId: string, conversationId: string) => {
      if (targetWorkspaceId && targetWorkspaceId !== activeWorkspaceHeaderId) {
        setActiveWorkspaceHeaderId(targetWorkspaceId);
        saveWorkspaceId(targetWorkspaceId);
        setWorkspaceId(targetWorkspaceId);
        pending.current = null;
        void refreshList();
      }
      location.hash = conversationId || "new";
      setSelected(conversationId);
      setError("");
      setAutoTakeoverNotice("");
      if (isNarrowMode) {
        setNarrowPane("chat");
      }
    },
    [isNarrowMode, refreshList],
  );

  const selectByConversationId = useCallback(
    (conversationId: string) => {
      const owner = workspacesRef.current.find((ws) =>
        ws.conversations.some((conv) => conv.id === conversationId),
      );
      selectSession(owner?.id ?? activeWorkspaceHeaderId, conversationId);
    },
    [selectSession],
  );

  const createWorkspace = useCallback(
    async (input: { name: string; rootPath?: string }) => {
      const created = await api<WorkspaceDir>("/workspaces", input);
      setActiveWorkspaceHeaderId(created.id);
      saveWorkspaceId(created.id);
      setWorkspaceId(created.id);
      location.hash = "new";
      setSelected("");
      setView(null);
      setError("");
      pending.current = null;
      await refreshList();
    },
    [refreshList],
  );

  const renameWorkspace = useCallback(
    async (workspace: WorkspaceDir, nextName: string) => {
      setBusy(true);
      setError("");
      try {
        await api<WorkspaceDir>(
          `/workspaces/${encodeURIComponent(workspace.id)}`,
          { name: nextName },
          undefined,
          "PATCH",
          workspace.id,
        );
        await refreshList();
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [refreshList],
  );

  const deleteWorkspace = useCallback(
    async (workspace: WorkspaceDir) => {
      setBusy(true);
      setError("");
      try {
        await api<{ ok: boolean }>(
          `/workspaces/${encodeURIComponent(workspace.id)}`,
          undefined,
          undefined,
          "DELETE",
          workspace.id,
        );
        if (workspaceId === workspace.id) {
          const fallbackId =
            defaultWorkspaceId || workspacesRef.current.find((w) => w.id !== workspace.id)?.id || "";
          setActiveWorkspaceHeaderId(fallbackId);
          saveWorkspaceId(fallbackId);
          setWorkspaceId(fallbackId);
          location.hash = "new";
          setSelected("");
          setView(null);
        }
        await refreshList();
      } catch (e) {
        setError(
          e instanceof ApiError && e.code === "workspace_has_active_runs"
            ? "该工作区仍有正在执行的任务，请先停止后再删除。"
            : String(e),
        );
      } finally {
        setBusy(false);
      }
    },
    [defaultWorkspaceId, refreshList, workspaceId],
  );

  const createSessionInWorkspace = useCallback(
    async (targetWorkspace: WorkspaceTreeNode) => {
      if (!connected || busy) return;
      setBusy(true);
      setError("");
      try {
        const activeCount = targetWorkspace.conversations.filter((c) => !c.archived).length;
        const preferredProfileId =
          targetWorkspace.id === workspaceId && profileId
            ? profileId
            : (targetWorkspace.defaultProfileId ?? undefined);
        let created: { id: string };
        try {
          created = await api<{ id: string }>(
            `/workspaces/${encodeURIComponent(targetWorkspace.id)}/conversations`,
            {
              ...meta(),
              ...(preferredProfileId ? { profileId: preferredProfileId } : {}),
              title: `对话 ${activeCount + 1}`,
            },
            undefined,
            "POST",
            targetWorkspace.id,
          );
        } catch (err) {
          if (!(err instanceof ApiError) || err.status !== 404) throw err;
          let fallbackProfile = preferredProfileId;
          if (!fallbackProfile) {
            const createdProfile = await api<{ id: string }>(
              "/profiles",
              { ...meta(), name: "默认身份" },
              undefined,
              "POST",
              targetWorkspace.id,
            );
            fallbackProfile = createdProfile.id;
          }
          created = await api<{ id: string }>(
            "/conversations",
            {
              ...meta(),
              profileId: fallbackProfile,
              title: `对话 ${activeCount + 1}`,
            },
            undefined,
            "POST",
            targetWorkspace.id,
          );
        }
        setActiveWorkspaceHeaderId(targetWorkspace.id);
        saveWorkspaceId(targetWorkspace.id);
        setWorkspaceId(targetWorkspace.id);
        location.hash = created.id;
        setSelected(created.id);
        setError("");
        setAutoTakeoverNotice("");
        if (isNarrowMode) {
          setNarrowPane("chat");
        }
        await refreshList();
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [busy, connected, isNarrowMode, profileId, refreshList, workspaceId],
  );

  const renameSession = useCallback(
    async (conv: Conversation, nextTitle: string) => {
      setBusy(true);
      setError("");
      try {
        await command(
          `/conversations/${conv.id}/rename`,
          conv.id,
          { ...meta(conv.version), title: nextTitle },
          conv.workspaceId,
        );
        await refreshList();
        if (selected === conv.id) {
          const fresh = await api<ConversationView>(
            `/conversations/${conv.id}`,
            undefined,
            undefined,
            "GET",
            conv.workspaceId,
          );
          setView(fresh);
        }
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(false);
      }
    },
    [refreshList, selected],
  );

  const archiveSession = useCallback(
    async (conv: Conversation, archived: boolean) => {
      if (busy) return;
      setBusy(true);
      setError("");
      try {
        await command(
          `/conversations/${conv.id}/archive`,
          conv.id,
          { ...meta(conv.version), archived },
          conv.workspaceId,
        );
        await refreshList();
        if (archived && selected === conv.id) {
          const ws = workspacesRef.current.find((item) => item.id === conv.workspaceId);
          const remaining = (ws?.conversations ?? []).filter((item) => !item.archived && item.id !== conv.id);
          const nextId = remaining[0]?.id ?? "";
          location.hash = nextId || "new";
          setSelected(nextId);
          if (!nextId) setView(null);
        } else if (!archived && selected === conv.id) {
          const fresh = await api<ConversationView>(
            `/conversations/${conv.id}`,
            undefined,
            undefined,
            "GET",
            conv.workspaceId,
          );
          setView(fresh);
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
    },
    [busy, refreshList, selected],
  );

  const deleteSessionFile = useCallback(
    async (targetWorkspaceId: string, conversationId: string, file: WorkspaceFileEntry) => {
      if (deletingFilePath) return;
      setDeletingFilePath(file.path);
      setError("");
      try {
        const params = new URLSearchParams({ path: file.path });
        await api<{ ok: boolean }>(
          `/conversations/${encodeURIComponent(conversationId)}/files?${params.toString()}`,
          undefined,
          undefined,
          "DELETE",
          targetWorkspaceId,
        );
        await loadSessionFiles(targetWorkspaceId, conversationId);
      } catch (e) {
        setError(String(e));
      } finally {
        setDeletingFilePath("");
      }
    },
    [deletingFilePath, loadSessionFiles],
  );

  const uploadFiles = useCallback(
    async (fileList: FileList | File[]) => {
      if (!selected || !connected) return;
      const incoming = Array.from(fileList);
      if (incoming.length === 0) return;
      const valid: File[] = [];
      const oversized: string[] = [];
      for (const file of incoming) {
        if (file.size > MAX_ATTACHMENT_BYTES) {
          oversized.push(file.name);
        } else {
          valid.push(file);
        }
      }
      if (oversized.length > 0) {
        setError(`以下文件超过 10 MB 限制，未上传：${oversized.join("、")}`);
      } else {
        setError("");
      }
      if (valid.length === 0) return;

      setUploadingCount((count) => count + valid.length);
      try {
        for (const file of valid) {
          const dataBase64 = await readFileAsBase64(file);
          await api<ConversationAttachment>(`/conversations/${selected}/attachments`, {
            name: file.name,
            ...(file.type ? { mimeType: file.type } : {}),
            dataBase64,
          });
        }
        const fresh = await api<ConversationView>(`/conversations/${selected}`);
        setView((old) =>
          old?.conversation.id === selected && old.conversation.version > fresh.conversation.version
            ? old
            : fresh,
        );
        if (activeWorkspaceHeaderId) {
          void loadSessionFiles(activeWorkspaceHeaderId, selected);
        }
      } catch (e) {
        setError(String(e));
      } finally {
        setUploadingCount((count) => Math.max(0, count - valid.length));
      }
    },
    [connected, loadSessionFiles, selected],
  );

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files;
    if (files && files.length > 0) {
      void uploadFiles(files);
    }
    event.target.value = "";
  }

  async function removeAttachment(attachmentId: string) {
    if (!selected || removingAttachmentId) return;
    setRemovingAttachmentId(attachmentId);
    setError("");
    try {
      await api<{ ok: boolean }>(
        `/conversations/${selected}/attachments/${encodeURIComponent(attachmentId)}`,
        undefined,
        undefined,
        "DELETE",
      );
      const fresh = await api<ConversationView>(`/conversations/${selected}`);
      setView((old) =>
        old?.conversation.id === selected && old.conversation.version > fresh.conversation.version
          ? old
          : fresh,
      );
      if (activeWorkspaceHeaderId) {
        void loadSessionFiles(activeWorkspaceHeaderId, selected);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setRemovingAttachmentId("");
    }
  }

  function handleComposerDragOver(event: DragEvent<HTMLFormElement>) {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  }

  function handleComposerDragLeave(event: DragEvent<HTMLFormElement>) {
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    setIsDragOver(false);
  }

  function handleComposerDrop(event: DragEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsDragOver(false);
    if (event.dataTransfer.files.length > 0) {
      void uploadFiles(event.dataTransfer.files);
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

  async function send(overrideText?: string) {
    const textToSend = overrideText !== undefined ? overrideText : draft;
    if (!view || !textToSend.trim() || busy) return;
    setBusy(true);
    setError("");
    pinnedToBottom.current = true;
    const autoResumeRunId = canAutoResumeOnSend && active ? active.id : null;
    try {
      if (pending.current?.conversationId !== selected || pending.current.text !== textToSend)
        pending.current = {
          conversationId: selected,
          text: textToSend,
          body: {
            ...meta(view.conversation.version),
            text: textToSend,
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
      if (overrideText === undefined) setDraft("");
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
    if (type === "resume" && needsBudgetExtension) {
      await extendBudgetAndResume();
      return;
    }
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
      await command(`/runs/${active.id}/budget`, selected, {
        ...meta(view.conversation.version),
        additionalMicros: budgetPlan.additionalMicros,
        additionalRequests: budgetPlan.additionalRequests,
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
      "检测到你操作了网页，已自动切换为人工控制 · 完成后稍候片刻或直接发消息即可自动继续",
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
    const bridge = getDesktopNotificationBridge();
    const unsubscribe = bridge?.onFocusConversation?.((conversationId) => {
      if (typeof conversationId === "string" && conversationId.trim()) {
        selectByConversationId(conversationId);
      }
    });
    return typeof unsubscribe === "function" ? unsubscribe : undefined;
  }, [selectByConversationId]);

  useEffect(() => {
    hasActiveConversationRef.current = allConversations.some(
      (c) =>
        !c.archived &&
        (c.activeStatus === "running" || c.activeStatus === "interrupting" || c.activeStatus === "queued"),
    );
    const bridge = getDesktopNotificationBridge();
    for (const c of allConversations) {
      if (c.archived) continue;
      const status = c.activeStatus ?? "";
      const prev = bgConvStatusesRef.current.get(c.id);
      bgConvStatusesRef.current.set(c.id, status);
      if (c.id === selected) continue;
      if (prev !== "running" && prev !== "interrupting") continue;
      const shouldNotify =
        status === "completed" ||
        (status === "suspended" && (c.activeReason === "handoff" || c.activeReason === "approval"));
      if (!shouldNotify) continue;
      const dedupeKey = `bg:${c.id}:${c.version}:${status}:${c.activeReason ?? ""}`;
      if (notifiedRunEventsRef.current.has(dedupeKey)) continue;
      notifiedRunEventsRef.current.add(dedupeKey);
      if (!bridge?.notify) continue;
      const title =
        status === "completed"
          ? "后台任务已完成"
          : c.activeReason === "handoff"
            ? "后台任务需要扫码 / 登录"
            : "后台任务等待操作审批";
      const body =
        status === "completed"
          ? `对话「${c.title}」已执行完成，点击查看结果。`
          : c.activeReason === "handoff"
            ? `对话「${c.title}」遇到登录或验证页面，点击前往处理。`
            : `对话「${c.title}」有敏感操作待批准，点击前往确认。`;
      void Promise.resolve(bridge.notify({ title, body, conversationId: c.id })).catch(() => {
        // Ignore notification bridge failures.
      });
    }
  }, [allConversations, selected]);

  useEffect(() => {
    if (!view) return;
    const bridge = getDesktopNotificationBridge();
    let shouldRefreshFiles = false;
    for (const item of view.runs) {
      const prevStatus = runStatusesRef.current.get(item.id);
      runStatusesRef.current.set(item.id, item.status);
      if (prevStatus !== "running" && prevStatus !== "interrupting") continue;
      if (item.status === "completed" || item.status === "stopped" || item.status === "failed") {
        shouldRefreshFiles = true;
      }
      const shouldNotify =
        item.status === "completed" ||
        (item.status === "suspended" && (item.reason === "handoff" || item.reason === "approval"));
      if (!shouldNotify) continue;
      const dedupeKey = `${item.id}:${item.status}:${item.reason ?? ""}`;
      if (notifiedRunEventsRef.current.has(dedupeKey)) continue;
      notifiedRunEventsRef.current.add(dedupeKey);
      if (!bridge?.notify) continue;
      const payload = buildRunNotification(view.conversation.title, item, view.conversation.id);
      void Promise.resolve(bridge.notify(payload)).catch(() => {
        // Ignore notification bridge failures when native notifications are unavailable.
      });
    }
    if (shouldRefreshFiles && view.conversation.workspaceId) {
      void loadSessionFiles(view.conversation.workspaceId, view.conversation.id);
    }
  }, [view, loadSessionFiles]);

  useEffect(() => {
    if (!takeoverInFlight.current && active?.reason !== "handoff" && active?.control !== "handoff") {
      setAutoTakeoverNotice("");
    }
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
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229)
      return;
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
            ? budgetPlan.statusText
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
      const data = (await response.json()) as {
        mode?: string;
        keyConfigured?: boolean;
        maxRequests?: number;
      };
      if (signal?.aborted) return;
      setNeedsModelSetup(data.mode === "pi" && data.keyConfigured === false);
      if (
        typeof data.maxRequests === "number" &&
        Number.isSafeInteger(data.maxRequests) &&
        data.maxRequests > 0
      ) {
        setSettingsMaxRequests(data.maxRequests);
      }
    } catch {
      // Silently ignore when settings endpoint is unavailable.
    }
  }, []);

  useEffect(() => {
    if (!connected) {
      setNeedsModelSetup(false);
      return;
    }
    const controller = new AbortController();
    void checkModelSetup(controller.signal);
    return () => controller.abort();
  }, [connected, checkModelSetup]);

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

  const starters = model?.mode === "pi" ? REAL_STARTERS : MOCK_STARTERS;
  const attachments = view?.attachments ?? [];
  const isRunInFlight =
    active?.status === "running" || active?.status === "queued" || active?.status === "interrupting";
  const needsChatAttention = Boolean(
    active?.status === "suspended" &&
      (active.reason === "approval" || active.reason === "input" || active.reason === "handoff"),
  );
  const showStopButton = Boolean(
    isRunInFlight && draft.trim().length === 0 && view?.allowedCommands.includes("stop"),
  );
  const scheduledTasksEnabledCount = scheduledTasks.filter((t) => t.enabled).length;
  const hasRunningScheduledTask = scheduledTasks.some((t) => t.lastStatus === "running");
  const workbenchStyle = { "--chat-width-raw": `${chatWidth}px` } as CSSProperties;

  const sidebarToggleButton = (
    <button
      type="button"
      className="wb-sidebar-toggle"
      aria-label={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
      title={sidebarOpen ? "收起侧边栏" : "展开侧边栏"}
      onClick={() => setSidebarOpen((open) => !open)}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="1.75" y="2.5" width="12.5" height="11" rx="2" stroke="currentColor" strokeWidth="1.35" />
        <path d="M5.75 2.5V13.5" stroke="currentColor" strokeWidth="1.35" />
      </svg>
    </button>
  );

  const narrowPaneSwitcher = isNarrowMode ? (
    <div className="wb-pane-tabs" role="tablist" aria-label="视图切换">
      <button
        type="button"
        role="tab"
        aria-selected={narrowPane === "chat"}
        className="wb-pane-tab"
        data-active={narrowPane === "chat" ? "true" : undefined}
        onClick={() => setNarrowPane("chat")}
      >
        <span>对话</span>
        {narrowPane !== "chat" && needsChatAttention && (
          <i className="wb-pane-tab-dot" data-tone="attention" aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={narrowPane === "browser"}
        className="wb-pane-tab"
        data-active={narrowPane === "browser" ? "true" : undefined}
        onClick={() => setNarrowPane("browser")}
      >
        <span>浏览器</span>
        {narrowPane !== "browser" && isRunInFlight && (
          <i className="wb-pane-tab-dot" data-tone="running" aria-hidden="true" />
        )}
      </button>
    </div>
  ) : null;

  return (
    <main
      className="workbench"
      style={workbenchStyle}
      data-sidebar={sidebarOpen ? "open" : "collapsed"}
      data-drawer={isDrawerMode ? "true" : undefined}
      data-narrow={isNarrowMode ? "true" : undefined}
      data-narrow-pane={isNarrowMode ? narrowPane : undefined}
      data-resizing={resizing ? "true" : undefined}
    >
      {isDrawerMode && sidebarOpen && (
        <div
          className="wb-drawer-backdrop"
          data-browser-occlude="true"
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <SidebarTree
        workspaces={workspaces}
        workspacesLoaded={workspacesLoaded}
        workspacesError={workspacesError}
        onRetryWorkspaces={() => {
          setWorkspacesError("");
          void refreshList();
        }}
        activeWorkspaceId={workspaceId}
        selectedConversationId={selected}
        busy={busy}
        connected={connected}
        model={model}
        connectionNotice={connectionNotice}
        activeProfileName={activeProfileName}
        scheduledTasksEnabledCount={scheduledTasksEnabledCount}
        hasRunningScheduledTask={hasRunningScheduledTask}
        sessionFilesByConv={sessionFilesByConv}
        deletingFilePath={deletingFilePath}
        isDrawerMode={isDrawerMode}
        onCloseDrawer={() => setSidebarOpen(false)}
        onSelectSession={selectSession}
        onCreateWorkspace={createWorkspace}
        onRenameWorkspace={renameWorkspace}
        onDeleteWorkspace={deleteWorkspace}
        onCreateSession={createSessionInWorkspace}
        onRenameSession={renameSession}
        onArchiveSession={archiveSession}
        onLoadSessionFiles={loadSessionFiles}
        onDeleteSessionFile={deleteSessionFile}
        onOpenScheduler={() => {
          if (isDrawerMode) setSidebarOpen(false);
          setSchedulerOpen(true);
        }}
        onOpenSettings={() => openSettings("model")}
      />

      <section className="workbench-chat" data-conversation-id={view?.conversation.id}>
        <header>
          <div className="wb-header-left">
            {sidebarToggleButton}
            <strong className="wb-chat-title" title={view?.conversation.title ?? "持续对话工作台"}>
              {view?.conversation.title ?? "持续对话工作台"}
            </strong>
          </div>
          <div className="wb-header-right">
            {narrowPaneSwitcher}
            {(!sidebarOpen || isDrawerMode) && (
              <button
                type="button"
                className="wb-header-icon-btn"
                aria-label="定时任务"
                title={
                  scheduledTasksEnabledCount > 0
                    ? `定时任务（${scheduledTasksEnabledCount} 个已启用）`
                    : "定时任务"
                }
                onClick={() => setSchedulerOpen(true)}
              >
                <Icon name="clock" />
                {scheduledTasksEnabledCount > 0 && (
                  <span
                    className="wb-tree-header-badge"
                    data-running={hasRunningScheduledTask ? "true" : undefined}
                  >
                    {scheduledTasksEnabledCount}
                  </span>
                )}
              </button>
            )}
            <span
              className="wb-status-pill"
              data-status={active?.status ?? run?.status ?? "idle"}
              data-reason={active?.reason ?? undefined}
              title={statusText}
            >
              {statusText}
            </span>
          </div>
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
              {view?.conversation.archived && (
                <span className="wb-meta-chip wb-meta-chip-archived">已归档</span>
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
                if (view.blockingConversation) selectByConversationId(view.blockingConversation.id);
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
              在左侧工作区树中选择或新建会话。每个会话拥有独立的网页标签页与文件目录，支持定时任务自动执行。
            </p>
            {activeWorkspace && (
              <button
                type="button"
                className="wb-btn-primary"
                disabled={busy || !connected}
                onClick={() => void createSessionInWorkspace(activeWorkspace)}
              >
                <Icon name="plus" />
                在「{activeWorkspace.name}」新建会话
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="wb-messages-stage">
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

                <StreamingReply
                  key={`replies:${view.conversation.id}`}
                  view={view}
                  command={command}
                  inlineHandoff
                  replyBusy={busy}
                  onQuickReply={(answer) => {
                    void send(answer);
                  }}
                />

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
                {needsBudgetExtension && (
                  <section className="wb-card wb-budget-card" aria-label="额度追加">
                    <div className="wb-card-header">
                      <span className="wb-card-title">
                        <Icon name="clock" />
                        <strong>{budgetPlan.title}</strong>
                      </span>
                    </div>
                    {budgetPlan.summaryLine && (
                      <p className="wb-budget-stats" role="status">
                        {budgetPlan.summaryLine}
                      </p>
                    )}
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
                        {budgetPlan.buttonLabel}
                      </button>
                    </div>
                  </section>
                )}
                {active?.status === "suspended" &&
                  !needsBudgetExtension &&
                  (active.reason === "no_progress" ||
                    active.reason === "model_error" ||
                    active.reason === "context" ||
                    active.reason === "paused") &&
                  view.allowedCommands.includes("resume") && (
                    <section className="wb-card wb-pause-card" aria-label="暂停恢复">
                      <div className="wb-card-header">
                        <span className="wb-card-title">
                          <Icon name="clock" />
                          <strong>
                            {active.reason === "no_progress"
                              ? "页面暂无新进展，已自动暂停"
                              : active.reason === "model_error"
                                ? "模型服务短暂异常，已暂停"
                                : active.reason === "context"
                                  ? "上下文整理暂停，可继续"
                                  : "执行已暂停"}
                          </strong>
                        </span>
                      </div>
                      <p className="wb-perm-desc">
                        当前网页和进度均已保留。你可以直接点击继续重试，或在下方输入框补充更具体的指引（如指定按钮或跳过某步）后自动继续。
                      </p>
                      <div className="wb-perm-actions">
                        <button
                          type="button"
                          className="wb-btn-primary"
                          disabled={busy}
                          onClick={() => {
                            void control("resume");
                          }}
                        >
                          继续执行
                        </button>
                      </div>
                    </section>
                  )}
                <PermissionCards
                  key={`permissions:${view.conversation.id}`}
                  view={view}
                  command={command}
                  inlineHandoff
                />
              </div>

              {showScrollBottom && (
                <button type="button" className="wb-scroll-bottom" onClick={scrollToBottom}>
                  <Icon name="down" />
                  回到底部
                </button>
              )}
            </div>

            <form
              onDragOver={handleComposerDragOver}
              onDragLeave={handleComposerDragLeave}
              onDrop={handleComposerDrop}
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <div className="wb-composer-box" data-drag-over={isDragOver ? "true" : undefined}>
                {(attachments.length > 0 || uploadingCount > 0) && (
                  <section className="wb-composer-attachments" aria-label="已附加文件">
                    {attachments.map((att) => {
                      const badge = classifyFileBadge(att.name, att.mimeType);
                      const hasExtracted = att.extractedText.trim().length > 0;
                      return (
                        <div key={att.id} className="wb-attachment-chip">
                          <span className="wb-attachment-badge" data-kind={badge.kind}>
                            {badge.label}
                          </span>
                          <span className="wb-attachment-name" title={att.name}>
                            {att.name}
                          </span>
                          <span className="wb-attachment-size">{formatFileSize(att.size)}</span>
                          {hasExtracted && (
                            <span
                              className="wb-attachment-extracted"
                              title="已解析文本内容，Agent 可直接阅读并引用"
                            >
                              ✓ 已解析
                            </span>
                          )}
                          <button
                            type="button"
                            className="wb-attachment-remove"
                            aria-label={`移除附件 ${att.name}`}
                            title="移除附件"
                            disabled={removingAttachmentId === att.id}
                            onClick={() => void removeAttachment(att.id)}
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                    {uploadingCount > 0 && (
                      <div className="wb-attachment-chip" data-uploading="true" role="status">
                        <span className="wb-attachment-name">正在上传 {uploadingCount} 个文件…</span>
                      </div>
                    )}
                  </section>
                )}

                <textarea
                  aria-label="发送需求"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder={
                    awaitingInput
                      ? "补充上面问题所需的非敏感信息，发送后继续原任务"
                      : model?.mode === "pi"
                        ? "描述你的需求，或拖入 PDF / DOCX / 图片附件（Enter 发送）"
                        : "演示：三轮聊天；模拟登录，填写草稿 A；读取草稿"
                  }
                />

                <div className="wb-composer-inner-bar">
                  <div className="wb-composer-inner-left">
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".pdf,.txt,.md,.csv,.json,.docx,.png,.jpg,.jpeg,.webp"
                      multiple
                      hidden
                      onChange={handleFileInputChange}
                    />
                    <button
                      type="button"
                      className="wb-composer-attach-btn"
                      aria-label="上传附件"
                      title="上传附件（PDF、DOCX、TXT、MD、CSV、JSON、图片，最大 10 MB）"
                      disabled={busy || uploadingCount > 0 || !connected}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Icon name="clip" />
                    </button>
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
                  </div>

                  <div className="wb-composer-inner-right">
                    {showStopButton ? (
                      <button
                        type="button"
                        className="wb-composer-submit-btn wb-composer-stop-btn"
                        data-action="stop"
                        aria-label="停止本轮"
                        title="停止本轮"
                        disabled={busy}
                        onClick={() => {
                          void control("stop");
                        }}
                      >
                        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                          <rect x="2" y="2" width="8" height="8" rx="1.8" fill="currentColor" />
                        </svg>
                      </button>
                    ) : (
                      <button
                        type="submit"
                        className="wb-composer-submit-btn wb-composer-send-btn"
                        data-action="send"
                        aria-label={awaitingInput ? "补充并继续" : "发送"}
                        title={
                          awaitingInput
                            ? "补充并继续"
                            : isRunInFlight
                              ? "发送消息调整当前任务"
                              : "发送 (Enter)"
                        }
                        disabled={busy || !draft.trim() || !view.allowedCommands.includes("message")}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                          <path
                            d="M8 12.6V3.6M8 3.6 4.2 7.4M8 3.6l3.8 3.8"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>
                    )}
                  </div>
                </div>
              </div>
              {(awaitingInput || canAutoResumeOnSend || active) && (
                <div className="wb-composer-hint">
                  <small>
                    {awaitingInput
                      ? "请补充上面问题所需的信息；发送后继续原任务，无需接管浏览器。不要发送密码、验证码或支付凭据。"
                      : needsBudgetExtension
                        ? "本轮额度已达上限 · 请点击上方「追加额度并继续」按钮恢复执行。"
                        : canAutoResumeOnSend
                          ? isLoginHandoff
                            ? "等待登录/验证 · 完成后自动核验继续，也可发送消息说明情况。"
                            : "人工操作中 · 停止操作片刻后自动恢复，或直接发送消息继续。"
                          : active?.status === "suspended" ||
                              (active?.status === "interrupting" && active.control !== "steer")
                            ? "消息会保存；完成上方确认或核实后再继续执行。"
                            : "发送消息可随时调整方向；直接点击右侧网页可自动接管。"}
                  </small>
                </div>
              )}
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
        onDoubleClick={() => setChatWidth(420)}
      />

      <section className="workbench-page">
        {isNarrowMode && (
          <div className="wb-page-narrow-bar">
            <div className="wb-header-left">
              {sidebarToggleButton}
              <strong className="wb-chat-title">{view?.conversation.title ?? "浏览器工作区"}</strong>
            </div>
            <div className="wb-header-right">
              {narrowPaneSwitcher}
              <span
                className="wb-status-pill"
                data-status={active?.status ?? run?.status ?? "idle"}
                data-reason={active?.reason ?? undefined}
              >
                {statusText}
              </span>
            </div>
          </div>
        )}
        {view ? (
          <DesktopBrowser
            key={view.browser.id}
            runStatus={active?.status === "running" ? "running" : "completed"}
            browserSession={{ id: view.browser.id, url: view.browser.url, profileId: view.profile.id }}
            canTakeover={Boolean(active && view.allowedCommands.includes("handoff"))}
            canResumeAgent={Boolean(
              active && !needsBudgetExtension && view.allowedCommands.includes("resume"),
            )}
            controlBusy={busy}
            takeoverNotice={autoTakeoverNotice}
            autoResumeOnIdle
            isLoginHandoff={isLoginHandoff}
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

      <SchedulerDialog
        open={schedulerOpen}
        workspaces={workspaces}
        activeWorkspaceId={workspaceId}
        connected={connected}
        onClose={() => setSchedulerOpen(false)}
        onTasksChanged={setScheduledTasks}
        onRunTriggered={() => {
          void refreshList();
        }}
        onJumpToSession={(targetWsId, targetConvId) => {
          selectSession(targetWsId, targetConvId);
          void refreshList();
        }}
      />

      <SettingsDialog
        open={settingsOpen}
        initialTab={settingsTab}
        onClose={() => setSettingsOpen(false)}
        onSaved={() => {
          void refreshList();
          void checkModelSetup();
        }}
        workspaceId={workspaceId}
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
