import type { WorkspaceDir, WorkspaceFileEntry } from "@pba/contracts/workbench";
import { Icon } from "../ui.tsx";

export type FileBadgeKind = "pdf" | "doc" | "text" | "img" | "other";

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function classifyFileBadge(
  fileName: string,
  mimeType?: string,
): { label: string; kind: FileBadgeKind } {
  const lower = fileName.toLowerCase();
  const mime = (mimeType ?? "").toLowerCase();
  if (lower.endsWith(".pdf") || mime === "application/pdf") {
    return { label: "PDF", kind: "pdf" };
  }
  if (lower.endsWith(".docx") || lower.endsWith(".doc") || mime.includes("wordprocessingml")) {
    return { label: "DOCX", kind: "doc" };
  }
  if (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".webp") ||
    lower.endsWith(".gif") ||
    mime.startsWith("image/")
  ) {
    return { label: "IMG", kind: "img" };
  }
  if (lower.endsWith(".csv") || mime === "text/csv") {
    return { label: "CSV", kind: "text" };
  }
  if (lower.endsWith(".json") || mime === "application/json") {
    return { label: "JSON", kind: "text" };
  }
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
    return { label: "MD", kind: "text" };
  }
  if (lower.endsWith(".txt") || mime.startsWith("text/")) {
    return { label: "TXT", kind: "text" };
  }
  const dotIndex = lower.lastIndexOf(".");
  if (dotIndex > 0 && lower.length - dotIndex <= 6) {
    return { label: lower.slice(dotIndex + 1).toUpperCase(), kind: "other" };
  }
  return { label: "FILE", kind: "other" };
}

export function joinWorkspaceFilePath(rootPath: string, relativePath: string): string {
  const cleanRoot = rootPath.replace(/[/\\]+$/, "");
  const cleanRel = relativePath.replace(/^[/\\]+/, "");
  return `${cleanRoot}/${cleanRel}`;
}

export function shortenPath(rawPath: string): string {
  const parts = rawPath.split(/[/\\]+/).filter(Boolean);
  if (parts.length <= 2) return rawPath;
  return `…/${parts.slice(-2).join("/")}`;
}

export function buildSessionDownloadHref(
  workspaceId: string,
  conversationId: string,
  filePath: string,
): string {
  const params = new URLSearchParams({
    path: filePath,
    workspaceId,
  });
  return `/workbench-api/conversations/${encodeURIComponent(conversationId)}/files/download?${params.toString()}`;
}

export interface SessionFilesListProps {
  workspace: WorkspaceDir;
  conversationId: string;
  sessionRootPath?: string;
  files: WorkspaceFileEntry[];
  loading: boolean;
  deletingPath?: string;
  onRefresh: () => void;
  onDeleteFile?: (file: WorkspaceFileEntry) => void;
}

export function SessionFilesList({
  workspace,
  conversationId,
  sessionRootPath,
  files,
  loading,
  deletingPath = "",
  onRefresh,
  onDeleteFile,
}: SessionFilesListProps) {
  const canReveal = Boolean(
    (workspace.rootPath || sessionRootPath) && typeof window.desktopBrowser?.revealPath === "function",
  );
  const artifacts = files.filter((file) => file.kind === "artifact");
  const uploads = files.filter((file) => file.kind === "upload");

  async function revealInFinder(file: WorkspaceFileEntry) {
    if (!window.desktopBrowser?.revealPath) return;
    const targetPath = file.workspaceRelativePath
      ? joinWorkspaceFilePath(workspace.rootPath, file.workspaceRelativePath)
      : sessionRootPath && file.kind === "artifact"
        ? joinWorkspaceFilePath(sessionRootPath, file.path)
        : joinWorkspaceFilePath(workspace.rootPath, file.path);
    try {
      await window.desktopBrowser.revealPath(targetPath);
    } catch {
      // Ignore reveal errors if path was moved externally.
    }
  }

  function renderFileRow(file: WorkspaceFileEntry) {
    const badge = classifyFileBadge(file.name, file.mimeType);
    const downloadHref = buildSessionDownloadHref(workspace.id, conversationId, file.path);
    const isDeleting = deletingPath === file.path;
    return (
      <li key={`${file.kind}:${file.path}`} className="wb-tree-file-row">
        <span className="wb-ws-file-badge wb-tree-file-badge" data-kind={badge.kind}>
          {badge.label}
        </span>
        <span className="wb-tree-file-name" title={`${file.path} · ${formatFileSize(file.size)}`}>
          {file.name}
        </span>
        <span className="wb-tree-file-size">{formatFileSize(file.size)}</span>
        <span className="wb-tree-file-actions">
          <a
            className="wb-tree-mini-btn"
            href={downloadHref}
            download={file.name}
            title={`下载 ${file.name}`}
            aria-label={`下载 ${file.name}`}
          >
            <Icon name="download" />
          </a>
          {canReveal && (
            <button
              type="button"
              className="wb-tree-mini-btn"
              title="在访达中显示"
              aria-label={`在访达中显示 ${file.name}`}
              onClick={() => void revealInFinder(file)}
            >
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M2.2 4.5c0-.8.7-1.5 1.5-1.5h2.7l1.2 1.4h4.7c.8 0 1.5.7 1.5 1.5v5.6c0 .8-.7 1.5-1.5 1.5H3.7c-.8 0-1.5-.7-1.5-1.5V4.5Z"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
          {file.kind === "artifact" && onDeleteFile && (
            <button
              type="button"
              className="wb-tree-mini-btn wb-tree-mini-btn-danger"
              title={`删除产物 ${file.name}`}
              aria-label={`删除产物 ${file.name}`}
              disabled={isDeleting}
              onClick={() => onDeleteFile(file)}
            >
              ×
            </button>
          )}
        </span>
      </li>
    );
  }

  return (
    <section className="wb-tree-files" aria-label="会话文件">
      <div className="wb-tree-files-head">
        <span className="wb-tree-files-label">
          <Icon name="file" />
          <span>会话文件</span>
          <span className="wb-tree-files-count">{files.length}</span>
        </span>
        <button
          type="button"
          className="wb-tree-mini-btn"
          aria-label="刷新会话文件"
          title="刷新会话文件"
          disabled={loading}
          onClick={onRefresh}
        >
          <Icon name="refresh" />
        </button>
      </div>

      {files.length === 0 ? (
        <p className="wb-tree-files-empty">{loading ? "正在读取文件…" : "此会话暂无文件"}</p>
      ) : (
        <div className="wb-tree-files-groups">
          {artifacts.length > 0 && (
            <div className="wb-tree-files-group">
              {uploads.length > 0 && <div className="wb-tree-files-subhead">产物 ({artifacts.length})</div>}
              <ul className="wb-tree-file-list">{artifacts.map(renderFileRow)}</ul>
            </div>
          )}
          {uploads.length > 0 && (
            <div className="wb-tree-files-group">
              {artifacts.length > 0 && <div className="wb-tree-files-subhead">上传 ({uploads.length})</div>}
              <ul className="wb-tree-file-list">{uploads.map(renderFileRow)}</ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
