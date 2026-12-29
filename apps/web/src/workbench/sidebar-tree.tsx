import type {
  Conversation,
  WorkspaceDir,
  WorkspaceFileEntry,
  WorkspaceTreeNode,
} from "@pba/contracts/workbench";
import { type FormEvent, type MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../ui.tsx";
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from "./context-menu.tsx";
import { SessionFilesList, shortenPath } from "./workspace-panel.tsx";

const EXPANDED_WORKSPACES_KEY = "pba.expandedWorkspaces";

export interface SessionFilesEntryState {
  loading: boolean;
  files: WorkspaceFileEntry[];
  sessionRootPath?: string;
}

export interface SidebarTreeProps {
  workspaces: WorkspaceTreeNode[];
  workspacesLoaded: boolean;
  workspacesError: string;
  onRetryWorkspaces: () => void;
  activeWorkspaceId: string;
  selectedConversationId: string;
  busy: boolean;
  connected: boolean;
  model: { mode: string; name: string } | null;
  connectionNotice: string;
  activeProfileName: string;
  scheduledTasksEnabledCount: number;
  hasRunningScheduledTask: boolean;
  sessionFilesByConv: Record<string, SessionFilesEntryState>;
  deletingFilePath: string;
  isDrawerMode: boolean;
  onCloseDrawer: () => void;
  onSelectSession: (workspaceId: string, conversationId: string) => void;
  onCreateWorkspace: (input: { name: string; rootPath?: string }) => Promise<void>;
  onRenameWorkspace: (workspace: WorkspaceDir, name: string) => Promise<void>;
  onDeleteWorkspace: (workspace: WorkspaceDir) => Promise<void>;
  onCreateSession: (workspace: WorkspaceTreeNode) => Promise<void>;
  onRenameSession: (conv: Conversation, title: string) => Promise<void>;
  onArchiveSession: (conv: Conversation, archived: boolean) => Promise<void>;
  onLoadSessionFiles: (workspaceId: string, conversationId: string) => Promise<void>;
  onDeleteSessionFile: (
    workspaceId: string,
    conversationId: string,
    file: WorkspaceFileEntry,
  ) => Promise<void>;
  onOpenScheduler: () => void;
  onOpenSettings: () => void;
}

function loadExpandedWorkspaces(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(EXPANDED_WORKSPACES_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "boolean") result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

function saveExpandedWorkspaces(state: Record<string, boolean>): void {
  try {
    localStorage.setItem(EXPANDED_WORKSPACES_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage access failures.
  }
}

function isConversationActive(conv: Conversation): boolean {
  return (
    conv.activeStatus === "running" ||
    conv.activeStatus === "interrupting" ||
    conv.activeStatus === "queued" ||
    conv.activeStatus === "suspended"
  );
}

function conversationStatusState(conv: Conversation): "running" | "queued" | "handoff" | "attention" | null {
  if (conv.activeStatus === "running" || conv.activeStatus === "interrupting") return "running";
  if (conv.activeStatus === "queued") return "queued";
  if (conv.activeStatus === "suspended") {
    return conv.activeReason === "handoff" ? "handoff" : "attention";
  }
  return null;
}

function conversationStatusTitle(conv: Conversation): string {
  if (conv.activeStatus === "running" || conv.activeStatus === "interrupting") return "执行中";
  if (conv.activeStatus === "queued") return "排队中";
  if (conv.activeStatus === "suspended") {
    return conv.activeReason === "handoff" ? "等待登录或人工处理" : "等待处理";
  }
  return "";
}

export function SidebarTree({
  workspaces,
  workspacesLoaded,
  workspacesError,
  onRetryWorkspaces,
  activeWorkspaceId,
  selectedConversationId,
  busy,
  connected,
  model,
  connectionNotice,
  activeProfileName,
  scheduledTasksEnabledCount,
  hasRunningScheduledTask,
  sessionFilesByConv,
  deletingFilePath,
  isDrawerMode,
  onCloseDrawer,
  onSelectSession,
  onCreateWorkspace,
  onRenameWorkspace,
  onDeleteWorkspace,
  onCreateSession,
  onRenameSession,
  onArchiveSession,
  onLoadSessionFiles,
  onDeleteSessionFile,
  onOpenScheduler,
  onOpenSettings,
}: SidebarTreeProps) {
  const [expandedWorkspaces, setExpandedWorkspaces] =
    useState<Record<string, boolean>>(loadExpandedWorkspaces);
  const [expandedFilesByConv, setExpandedFilesByConv] = useState<Record<string, boolean>>({});
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [creatingWorkspace, setCreatingWorkspace] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [newWsRootPath, setNewWsRootPath] = useState("");
  const [creatingSubmitting, setCreatingSubmitting] = useState(false);
  const [createError, setCreateError] = useState("");
  const [editing, setEditing] = useState<
    { kind: "workspace"; id: string } | { kind: "session"; id: string } | null
  >(null);
  const [editDraft, setEditDraft] = useState("");
  const [confirmDeleteWsId, setConfirmDeleteWsId] = useState("");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const editCommitRef = useRef(false);
  const editInputRef = useRef<HTMLInputElement>(null);
  const newWsInputRef = useRef<HTMLInputElement>(null);

  const canPickDirectory = typeof window.desktopBrowser?.pickDirectory === "function";
  const canReveal = typeof window.desktopBrowser?.revealPath === "function";

  // Ensure active workspace is expanded when switching or on initial load.
  useEffect(() => {
    if (!activeWorkspaceId) return;
    setExpandedWorkspaces((prev) => {
      if (prev[activeWorkspaceId] !== undefined) return prev;
      const next = { ...prev, [activeWorkspaceId]: true };
      saveExpandedWorkspaces(next);
      return next;
    });
  }, [activeWorkspaceId]);

  useEffect(() => {
    if (editing) {
      window.desktopBrowser?.focusUi?.();
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }
  }, [editing]);

  useEffect(() => {
    if (creatingWorkspace) {
      window.desktopBrowser?.focusUi?.();
      newWsInputRef.current?.focus();
    }
  }, [creatingWorkspace]);

  const toggleWorkspace = useCallback(
    (workspaceId: string) => {
      setExpandedWorkspaces((prev) => {
        const currentlyExpanded = prev[workspaceId] ?? workspaceId === activeWorkspaceId;
        const next = { ...prev, [workspaceId]: !currentlyExpanded };
        saveExpandedWorkspaces(next);
        return next;
      });
    },
    [activeWorkspaceId],
  );

  const toggleSessionFiles = useCallback(
    (workspaceId: string, conversationId: string) => {
      setExpandedFilesByConv((prev) => {
        const nextOpen = !prev[conversationId];
        if (nextOpen) {
          void onLoadSessionFiles(workspaceId, conversationId);
        }
        return { ...prev, [conversationId]: nextOpen };
      });
    },
    [onLoadSessionFiles],
  );

  const closeMenu = useCallback(() => setContextMenu(null), []);

  function startWorkspaceRename(ws: WorkspaceDir) {
    editCommitRef.current = false;
    setConfirmDeleteWsId("");
    setEditing({ kind: "workspace", id: ws.id });
    setEditDraft(ws.name);
  }

  function startSessionRename(conv: Conversation) {
    editCommitRef.current = false;
    setEditing({ kind: "session", id: conv.id });
    setEditDraft(conv.title);
  }

  async function commitWorkspaceRename(ws: WorkspaceDir) {
    if (editCommitRef.current) return;
    editCommitRef.current = true;
    const trimmed = editDraft.trim();
    setEditing(null);
    if (!trimmed || trimmed === ws.name) {
      editCommitRef.current = false;
      return;
    }
    try {
      await onRenameWorkspace(ws, trimmed);
    } finally {
      editCommitRef.current = false;
    }
  }

  async function commitSessionRename(conv: Conversation) {
    if (editCommitRef.current) return;
    editCommitRef.current = true;
    const trimmed = editDraft.trim();
    setEditing(null);
    if (!trimmed || trimmed === conv.title) {
      editCommitRef.current = false;
      return;
    }
    try {
      await onRenameSession(conv, trimmed);
    } finally {
      editCommitRef.current = false;
    }
  }

  async function handlePickDirectory() {
    if (!window.desktopBrowser?.pickDirectory) return;
    try {
      const picked = await window.desktopBrowser.pickDirectory();
      if (picked) {
        setNewWsRootPath(picked);
        if (!newWsName.trim()) {
          const base = picked
            .split(/[/\\]+/)
            .filter(Boolean)
            .at(-1);
          if (base) setNewWsName(base);
        }
      }
    } catch {
      setCreateError("选择本地目录失败，可留空使用默认隔离目录。");
    } finally {
      window.desktopBrowser?.focusUi?.();
      newWsInputRef.current?.focus();
    }
  }

  async function handleCreateWorkspaceSubmit(event: FormEvent) {
    event.preventDefault();
    const trimmed = newWsName.trim();
    if (!trimmed || creatingSubmitting) return;
    setCreatingSubmitting(true);
    setCreateError("");
    try {
      await onCreateWorkspace({
        name: trimmed,
        ...(newWsRootPath.trim() ? { rootPath: newWsRootPath.trim() } : {}),
      });
      setNewWsName("");
      setNewWsRootPath("");
      setCreatingWorkspace(false);
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : String(error));
    } finally {
      setCreatingSubmitting(false);
    }
  }

  function openWorkspaceMenu(ws: WorkspaceTreeNode, x: number, y: number) {
    const hasActiveRun = ws.conversations.some((conv) => !conv.archived && isConversationActive(conv));
    const items: ContextMenuItem[] = [
      {
        id: "new-session",
        label: "新建会话",
        icon: "plus",
        disabled: busy || !connected,
        onSelect: () => {
          setExpandedWorkspaces((prev) => {
            const next = { ...prev, [ws.id]: true };
            saveExpandedWorkspaces(next);
            return next;
          });
          void onCreateSession(ws);
        },
      },
      {
        id: "rename-workspace",
        label: "重命名工作区",
        icon: "command",
        disabled: busy || !connected,
        onSelect: () => startWorkspaceRename(ws),
      },
    ];
    if (canReveal && ws.rootPath) {
      items.push({
        id: "reveal-workspace",
        label: "在访达中打开目录",
        icon: "file",
        onSelect: () => {
          void window.desktopBrowser?.revealPath?.(ws.rootPath).catch(() => {});
        },
      });
    }
    if (!ws.isDefault) {
      items.push({
        id: "delete-workspace",
        label: "删除工作区",
        icon: "close",
        danger: true,
        separatorBefore: true,
        disabled: busy || !connected || hasActiveRun,
        ...(hasActiveRun ? { hint: "有任务运行中" } : {}),
        onSelect: () => setConfirmDeleteWsId(ws.id),
      });
    }
    setContextMenu({ x, y, items, ariaLabel: `工作区「${ws.name}」操作` });
  }

  function openSessionMenu(ws: WorkspaceTreeNode, conv: Conversation, x: number, y: number) {
    const filesOpen = Boolean(expandedFilesByConv[conv.id]);
    const running = isConversationActive(conv);
    const items: ContextMenuItem[] = [
      {
        id: "toggle-files",
        label: filesOpen ? "收起会话文件" : "查看会话文件",
        icon: "file",
        onSelect: () => toggleSessionFiles(ws.id, conv.id),
      },
      {
        id: "rename-session",
        label: "重命名会话",
        icon: "command",
        disabled: busy || !connected || conv.archived,
        ...(conv.archived ? { hint: "已归档" } : {}),
        onSelect: () => startSessionRename(conv),
      },
      {
        id: "archive-session",
        label: conv.archived ? "取消归档" : "归档会话",
        icon: conv.archived ? "refresh" : "history",
        separatorBefore: true,
        disabled: busy || !connected || (!conv.archived && running),
        ...(!conv.archived && running ? { hint: "执行中不可归档" } : {}),
        onSelect: () => {
          void onArchiveSession(conv, !conv.archived);
        },
      },
    ];
    setContextMenu({ x, y, items, ariaLabel: `会话「${conv.title}」操作` });
  }

  function menuPosFromButton(event: MouseEvent<HTMLButtonElement>): { x: number; y: number } {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: rect.left, y: rect.bottom + 4 };
  }

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const totalRunningCount = workspaces.reduce(
    (sum, ws) =>
      sum +
      ws.conversations.filter(
        (c) => !c.archived && (c.activeStatus === "running" || c.activeStatus === "interrupting"),
      ).length,
    0,
  );
  const archivedEntries: { workspace: WorkspaceTreeNode; conversation: Conversation }[] = [];
  for (const ws of workspaces) {
    for (const conv of ws.conversations) {
      if (!conv.archived) continue;
      if (
        !normalizedQuery ||
        conv.title.toLowerCase().includes(normalizedQuery) ||
        ws.name.toLowerCase().includes(normalizedQuery)
      ) {
        archivedEntries.push({ workspace: ws, conversation: conv });
      }
    }
  }

  const visibleWorkspaces = workspaces
    .map((ws) => {
      const activeConvs = ws.conversations.filter((c) => !c.archived);
      const wsMatches = normalizedQuery.length > 0 && ws.name.toLowerCase().includes(normalizedQuery);
      const filteredActive =
        normalizedQuery.length === 0 || wsMatches
          ? activeConvs
          : activeConvs.filter((c) => c.title.toLowerCase().includes(normalizedQuery));
      return {
        ws,
        activeConvs,
        filteredActive,
        matchesQuery: normalizedQuery.length === 0 || wsMatches || filteredActive.length > 0,
      };
    })
    .filter((entry) => entry.matchesQuery);

  return (
    <aside className="wb-sidebar" aria-label="工作区与会话导航">
      <div className="wb-tree-header">
        <div className="wb-brand-mark">
          <span className="wb-logo" aria-hidden="true">
            <Icon name="spark" />
          </span>
          <div className="wb-brand-text">
            <strong>Browse Agent</strong>
            <span
              className="wb-model-pill"
              title={model?.mode === "pi" ? `真实模型 · ${model.name}` : (model?.name ?? "连接中")}
            >
              <i className="wb-conn-dot" data-connected={connected ? "true" : "false"} />
              <span className="wb-model-pill-label">
                {model?.mode === "pi" ? model.name : (model?.name ?? "连接中")}
              </span>
            </span>
          </div>
        </div>

        <div className="wb-tree-header-actions">
          <button
            type="button"
            className="wb-tree-header-btn"
            aria-label="定时任务"
            title={
              scheduledTasksEnabledCount > 0
                ? `定时任务（${scheduledTasksEnabledCount} 个已启用）`
                : "定时任务"
            }
            onClick={onOpenScheduler}
          >
            <Icon name="clock" />
            {(scheduledTasksEnabledCount > 0 || hasRunningScheduledTask) && (
              <span
                className="wb-tree-header-badge"
                data-running={hasRunningScheduledTask ? "true" : undefined}
              >
                {scheduledTasksEnabledCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className="wb-tree-header-btn"
            aria-label="新建工作区"
            title="新建工作区"
            disabled={busy || !connected}
            onClick={() => {
              setCreatingWorkspace((prev) => !prev);
              setCreateError("");
            }}
          >
            <Icon name="plus" />
          </button>
          {isDrawerMode && (
            <button
              type="button"
              className="wb-tree-header-btn"
              aria-label="关闭侧边栏"
              title="关闭侧边栏"
              onClick={onCloseDrawer}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      </div>

      {creatingWorkspace && (
        <form
          className="wb-ws-inline-create"
          aria-label="新建工作区"
          onSubmit={(event) => void handleCreateWorkspaceSubmit(event)}
        >
          <input
            ref={newWsInputRef}
            type="text"
            className="wb-ws-create-input"
            aria-label="工作区名称"
            placeholder="新工作区名称，如：求职季"
            value={newWsName}
            disabled={creatingSubmitting}
            onChange={(event) => setNewWsName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                setCreatingWorkspace(false);
                setCreateError("");
              }
            }}
          />
          {canPickDirectory && (
            <div className="wb-ws-dir-row">
              <button
                type="button"
                className="wb-ws-dir-btn"
                disabled={creatingSubmitting}
                onClick={() => void handlePickDirectory()}
              >
                {newWsRootPath ? shortenPath(newWsRootPath) : "绑定本地目录（可选）"}
              </button>
              {newWsRootPath && (
                <button
                  type="button"
                  className="wb-ws-dir-clear"
                  aria-label="清除所选目录"
                  disabled={creatingSubmitting}
                  onClick={() => setNewWsRootPath("")}
                >
                  ×
                </button>
              )}
            </div>
          )}
          {createError && (
            <p className="wb-ws-create-error" role="alert">
              {createError}
            </p>
          )}
          <div className="wb-ws-create-actions">
            <button
              type="submit"
              className="wb-btn-primary wb-ws-create-submit"
              disabled={creatingSubmitting || !newWsName.trim()}
            >
              {creatingSubmitting ? "创建中…" : "创建"}
            </button>
            <button
              type="button"
              className="wb-btn-secondary wb-ws-create-cancel"
              disabled={creatingSubmitting}
              onClick={() => {
                setCreatingWorkspace(false);
                setCreateError("");
                setNewWsName("");
                setNewWsRootPath("");
              }}
            >
              取消
            </button>
          </div>
        </form>
      )}

      <div className="wb-tree-search-wrap">
        <Icon name="search" className="wb-tree-search-icon" />
        <input
          type="search"
          className="wb-tree-search"
          aria-label="搜索工作区与会话"
          placeholder="搜索会话或工作区…"
          value={searchQuery}
          onChange={(event) => setSearchQuery(event.target.value)}
        />
        {totalRunningCount > 0 && (
          <span className="wb-tree-running-pill" title={`${totalRunningCount} 个会话正在并行执行`}>
            {totalRunningCount}
          </span>
        )}
      </div>

      {connectionNotice && (
        <p className="wb-conn-banner" role="status">
          {connectionNotice}
        </p>
      )}

      <nav className="wb-tree-scroll" aria-label="工作区与会话树">
        {visibleWorkspaces.length === 0 ? (
          normalizedQuery ? (
            <p className="wb-nav-empty">没有匹配的工作区或会话</p>
          ) : workspacesError ? (
            <div className="wb-tree-error" role="alert">
              <p>工作区加载失败：{workspacesError}</p>
              <button
                type="button"
                className="wb-btn-secondary wb-tree-retry-btn"
                onClick={onRetryWorkspaces}
              >
                重试
              </button>
            </div>
          ) : !workspacesLoaded ? (
            <p className="wb-nav-empty">正在加载工作区…</p>
          ) : (
            <p className="wb-nav-empty">暂无工作区，点击右上角 + 新建</p>
          )
        ) : (
          <ul className="wb-tree" aria-label="工作区目录树">
            {visibleWorkspaces.map(({ ws, activeConvs, filteredActive }) => {
              const isExpanded =
                normalizedQuery.length > 0
                  ? true
                  : (expandedWorkspaces[ws.id] ?? ws.id === activeWorkspaceId);
              const isCurrentWorkspace = ws.id === activeWorkspaceId;
              const hasRunningChild = activeConvs.some(
                (conv) => conv.activeStatus === "running" || conv.activeStatus === "interrupting",
              );
              const isEditingWs = editing?.kind === "workspace" && editing.id === ws.id;
              const isConfirmingDelete = confirmDeleteWsId === ws.id;

              return (
                <li
                  key={ws.id}
                  className="wb-tree-ws-branch"
                  data-active-workspace={isCurrentWorkspace ? "true" : undefined}
                >
                  {isEditingWs ? (
                    <form
                      className="wb-tree-rename-form"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void commitWorkspaceRename(ws);
                      }}
                    >
                      <input
                        ref={editInputRef}
                        type="text"
                        aria-label="重命名工作区"
                        value={editDraft}
                        onChange={(event) => setEditDraft(event.target.value)}
                        onBlur={() => void commitWorkspaceRename(ws)}
                        onKeyDown={(event) => {
                          if (
                            event.key === "Escape" &&
                            !event.nativeEvent.isComposing &&
                            event.keyCode !== 229
                          ) {
                            event.preventDefault();
                            editCommitRef.current = true;
                            setEditing(null);
                          }
                        }}
                      />
                    </form>
                  ) : (
                    <div className="wb-tree-ws-row" data-current={isCurrentWorkspace ? "true" : undefined}>
                      <button
                        type="button"
                        className="wb-tree-ws-main"
                        aria-expanded={isExpanded}
                        title={ws.rootPath ? `${ws.name} · ${ws.rootPath}` : ws.name}
                        onClick={() => toggleWorkspace(ws.id)}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          openWorkspaceMenu(ws, event.clientX, event.clientY);
                        }}
                      >
                        <Icon name="chevron" className={`wb-tree-chevron ${isExpanded ? "open" : ""}`} />
                        <span className="wb-tree-folder-icon" aria-hidden="true">
                          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                            <path
                              d="M2.2 4.5c0-.8.7-1.5 1.5-1.5h2.7l1.2 1.4h4.7c.8 0 1.5.7 1.5 1.5v5.6c0 .8-.7 1.5-1.5 1.5H3.7c-.8 0-1.5-.7-1.5-1.5V4.5Z"
                              stroke="currentColor"
                              strokeWidth="1.35"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </span>
                        <span className="wb-tree-ws-name">{ws.name}</span>
                        {!isExpanded && hasRunningChild && (
                          <i className="wb-nav-status-dot" data-state="running" title="有会话执行中" />
                        )}
                      </button>

                      <span className="wb-tree-row-trail">
                        <span className="wb-tree-count">{activeConvs.length}</span>
                        <span className="wb-tree-hover-actions">
                          <button
                            type="button"
                            className="wb-tree-action-btn"
                            aria-label={`在「${ws.name}」新建会话`}
                            title="新建会话"
                            disabled={busy || !connected}
                            onClick={(event) => {
                              event.stopPropagation();
                              setExpandedWorkspaces((prev) => {
                                const next = { ...prev, [ws.id]: true };
                                saveExpandedWorkspaces(next);
                                return next;
                              });
                              void onCreateSession(ws);
                            }}
                          >
                            <Icon name="plus" />
                          </button>
                          <button
                            type="button"
                            className="wb-tree-action-btn"
                            aria-label={`工作区「${ws.name}」更多操作`}
                            title="更多操作（右键亦可打开）"
                            onClick={(event) => {
                              event.stopPropagation();
                              const pos = menuPosFromButton(event);
                              openWorkspaceMenu(ws, pos.x, pos.y);
                            }}
                          >
                            <Icon name="more" />
                          </button>
                        </span>
                      </span>
                    </div>
                  )}

                  {isConfirmingDelete && (
                    <div className="wb-tree-confirm-bar" role="alert">
                      <span>删除「{ws.name}」？</span>
                      <div className="wb-tree-confirm-actions">
                        <button
                          type="button"
                          className="wb-profile-clear-confirm-btn"
                          disabled={busy}
                          onClick={() => {
                            setConfirmDeleteWsId("");
                            void onDeleteWorkspace(ws);
                          }}
                        >
                          确认
                        </button>
                        <button
                          type="button"
                          className="wb-profile-clear-cancel-btn"
                          onClick={() => setConfirmDeleteWsId("")}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}

                  {isExpanded && (
                    <ul className="wb-tree-children">
                      {filteredActive.length === 0 ? (
                        <li>
                          <button
                            type="button"
                            className="wb-tree-empty-add"
                            disabled={busy || !connected}
                            onClick={() => void onCreateSession(ws)}
                          >
                            <Icon name="plus" />
                            <span>新建首个会话</span>
                          </button>
                        </li>
                      ) : (
                        filteredActive.map((conv) => {
                          const isSelected = conv.id === selectedConversationId;
                          const isEditingConv = editing?.kind === "session" && editing.id === conv.id;
                          const statusState = conversationStatusState(conv);
                          const filesOpen = Boolean(expandedFilesByConv[conv.id]);
                          const fileEntryState = sessionFilesByConv[conv.id];
                          const knownFileCount = fileEntryState?.files.length ?? 0;

                          return (
                            <li key={conv.id} className="wb-tree-session-node">
                              {isEditingConv ? (
                                <form
                                  className="wb-tree-rename-form wb-tree-rename-session"
                                  onSubmit={(event) => {
                                    event.preventDefault();
                                    void commitSessionRename(conv);
                                  }}
                                >
                                  <input
                                    ref={editInputRef}
                                    type="text"
                                    aria-label="重命名会话"
                                    value={editDraft}
                                    onChange={(event) => setEditDraft(event.target.value)}
                                    onBlur={() => void commitSessionRename(conv)}
                                    onKeyDown={(event) => {
                                      if (
                                        event.key === "Escape" &&
                                        !event.nativeEvent.isComposing &&
                                        event.keyCode !== 229
                                      ) {
                                        event.preventDefault();
                                        editCommitRef.current = true;
                                        setEditing(null);
                                      }
                                    }}
                                  />
                                </form>
                              ) : (
                                <div
                                  className="wb-tree-session-row"
                                  data-active={isSelected ? "true" : undefined}
                                >
                                  <button
                                    type="button"
                                    className="wb-tree-session-main"
                                    aria-current={isSelected ? "page" : undefined}
                                    title={conv.title}
                                    onClick={() => {
                                      onSelectSession(ws.id, conv.id);
                                      if (isDrawerMode) onCloseDrawer();
                                    }}
                                    onContextMenu={(event) => {
                                      event.preventDefault();
                                      openSessionMenu(ws, conv, event.clientX, event.clientY);
                                    }}
                                  >
                                    {statusState ? (
                                      <i
                                        className="wb-tree-status-dot"
                                        data-state={statusState}
                                        title={conversationStatusTitle(conv)}
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <Icon name="browser" className="wb-tree-session-icon" />
                                    )}
                                    <span className="wb-tree-session-title">{conv.title}</span>
                                  </button>

                                  <span className="wb-tree-row-trail">
                                    {knownFileCount > 0 && (
                                      <button
                                        type="button"
                                        className="wb-tree-file-pill"
                                        data-open={filesOpen ? "true" : undefined}
                                        title={`${knownFileCount} 个会话文件`}
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          toggleSessionFiles(ws.id, conv.id);
                                        }}
                                      >
                                        {knownFileCount}
                                      </button>
                                    )}
                                    <span className="wb-tree-hover-actions">
                                      <button
                                        type="button"
                                        className="wb-tree-action-btn"
                                        data-open={filesOpen ? "true" : undefined}
                                        aria-label={
                                          filesOpen
                                            ? `收起「${conv.title}」文件`
                                            : `查看「${conv.title}」文件`
                                        }
                                        title={filesOpen ? "收起会话文件" : "查看会话文件"}
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          toggleSessionFiles(ws.id, conv.id);
                                        }}
                                      >
                                        <Icon name="file" />
                                      </button>
                                      <button
                                        type="button"
                                        className="wb-tree-action-btn"
                                        aria-label={`会话「${conv.title}」更多操作`}
                                        title="更多操作（右键亦可打开）"
                                        onClick={(event) => {
                                          event.stopPropagation();
                                          const pos = menuPosFromButton(event);
                                          openSessionMenu(ws, conv, pos.x, pos.y);
                                        }}
                                      >
                                        <Icon name="more" />
                                      </button>
                                    </span>
                                  </span>
                                </div>
                              )}

                              {filesOpen && (
                                <SessionFilesList
                                  workspace={ws}
                                  conversationId={conv.id}
                                  {...(fileEntryState?.sessionRootPath
                                    ? { sessionRootPath: fileEntryState.sessionRootPath }
                                    : {})}
                                  files={fileEntryState?.files ?? []}
                                  loading={fileEntryState?.loading ?? false}
                                  deletingPath={deletingFilePath}
                                  onRefresh={() => void onLoadSessionFiles(ws.id, conv.id)}
                                  onDeleteFile={(file) => void onDeleteSessionFile(ws.id, conv.id, file)}
                                />
                              )}
                            </li>
                          );
                        })
                      )}
                    </ul>
                  )}
                </li>
              );
            })}

            {archivedEntries.length > 0 && (
              <li className="wb-tree-archived-branch">
                <button
                  type="button"
                  className="wb-tree-archived-toggle"
                  aria-expanded={archivedExpanded}
                  onClick={() => setArchivedExpanded((prev) => !prev)}
                >
                  <Icon name="chevron" className={`wb-tree-chevron ${archivedExpanded ? "open" : ""}`} />
                  <Icon name="history" className="wb-tree-archived-icon" />
                  <span>已归档会话</span>
                  <span className="wb-tree-count">{archivedEntries.length}</span>
                </button>
                {(archivedExpanded || normalizedQuery.length > 0) && (
                  <ul className="wb-tree-children">
                    {archivedEntries.map(({ workspace, conversation }) => {
                      const isSelected = conversation.id === selectedConversationId;
                      const isEditingArchived = editing?.kind === "session" && editing.id === conversation.id;
                      const filesOpen = Boolean(expandedFilesByConv[conversation.id]);
                      const fileEntryState = sessionFilesByConv[conversation.id];
                      const knownFileCount = fileEntryState?.files.length ?? 0;
                      return (
                        <li key={conversation.id} className="wb-tree-session-node">
                          {isEditingArchived ? (
                            <form
                              className="wb-tree-rename-form wb-tree-rename-session"
                              onSubmit={(event) => {
                                event.preventDefault();
                                void commitSessionRename(conversation);
                              }}
                            >
                              <input
                                ref={editInputRef}
                                type="text"
                                aria-label="重命名会话"
                                value={editDraft}
                                onChange={(event) => setEditDraft(event.target.value)}
                                onBlur={() => void commitSessionRename(conversation)}
                                onKeyDown={(event) => {
                                  if (
                                    event.key === "Escape" &&
                                    !event.nativeEvent.isComposing &&
                                    event.keyCode !== 229
                                  ) {
                                    event.preventDefault();
                                    editCommitRef.current = true;
                                    setEditing(null);
                                  }
                                }}
                              />
                            </form>
                          ) : (
                            <div
                              className="wb-tree-session-row wb-tree-session-archived"
                              data-active={isSelected ? "true" : undefined}
                            >
                              <button
                                type="button"
                                className="wb-tree-session-main"
                                aria-current={isSelected ? "page" : undefined}
                                title={`${workspace.name} / ${conversation.title}（已归档）`}
                                onClick={() => {
                                  onSelectSession(workspace.id, conversation.id);
                                  if (isDrawerMode) onCloseDrawer();
                                }}
                                onContextMenu={(event) => {
                                  event.preventDefault();
                                  openSessionMenu(workspace, conversation, event.clientX, event.clientY);
                                }}
                              >
                                <Icon name="history" className="wb-tree-session-icon" />
                                <span className="wb-tree-session-title">{conversation.title}</span>
                                <span className="wb-tree-archived-ws">{workspace.name}</span>
                              </button>
                              <span className="wb-tree-row-trail">
                                {knownFileCount > 0 && (
                                  <button
                                    type="button"
                                    className="wb-tree-file-pill"
                                    data-open={filesOpen ? "true" : undefined}
                                    title={`${knownFileCount} 个会话文件`}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      toggleSessionFiles(workspace.id, conversation.id);
                                    }}
                                  >
                                    {knownFileCount}
                                  </button>
                                )}
                                <span className="wb-tree-hover-actions">
                                  <button
                                    type="button"
                                    className="wb-tree-action-btn"
                                    data-open={filesOpen ? "true" : undefined}
                                    aria-label={
                                      filesOpen
                                        ? `收起「${conversation.title}」文件`
                                        : `查看「${conversation.title}」文件`
                                    }
                                    title={filesOpen ? "收起会话文件" : "查看会话文件"}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      toggleSessionFiles(workspace.id, conversation.id);
                                    }}
                                  >
                                    <Icon name="file" />
                                  </button>
                                  <button
                                    type="button"
                                    className="wb-tree-action-btn"
                                    aria-label={`取消归档「${conversation.title}」`}
                                    title="取消归档"
                                    disabled={busy || !connected}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      void onArchiveSession(conversation, false);
                                    }}
                                  >
                                    <Icon name="refresh" />
                                  </button>
                                  <button
                                    type="button"
                                    className="wb-tree-action-btn"
                                    aria-label={`已归档会话「${conversation.title}」更多操作`}
                                    title="更多操作"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      const pos = menuPosFromButton(event);
                                      openSessionMenu(workspace, conversation, pos.x, pos.y);
                                    }}
                                  >
                                    <Icon name="more" />
                                  </button>
                                </span>
                              </span>
                            </div>
                          )}

                          {filesOpen && (
                            <SessionFilesList
                              workspace={workspace}
                              conversationId={conversation.id}
                              {...(fileEntryState?.sessionRootPath
                                ? { sessionRootPath: fileEntryState.sessionRootPath }
                                : {})}
                              files={fileEntryState?.files ?? []}
                              loading={fileEntryState?.loading ?? false}
                              deletingPath={deletingFilePath}
                              onRefresh={() => void onLoadSessionFiles(workspace.id, conversation.id)}
                              onDeleteFile={(file) =>
                                void onDeleteSessionFile(workspace.id, conversation.id, file)
                              }
                            />
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            )}
          </ul>
        )}
      </nav>

      <div className="wb-sidebar-footer">
        <button
          type="button"
          className="wb-sidebar-settings-entry wb-sidebar-settings-compact"
          aria-label="打开设置"
          title="打开设置（模型、浏览器身份与运行偏好）"
          onClick={() => {
            onOpenSettings();
            if (isDrawerMode) onCloseDrawer();
          }}
        >
          <span className="wb-sidebar-settings-icon" aria-hidden="true">
            <Icon name="settings" />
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

      <ContextMenu menu={contextMenu} onClose={closeMenu} />
    </aside>
  );
}
