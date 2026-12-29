import { type Conversation, RuntimeError } from "./index.ts";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_WORKSPACE_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_EXTRACTED_TEXT_CHARS = 16000;

export interface WorkspaceDir {
  id: string;
  name: string;
  rootPath: string;
  createdAt: string;
  isDefault?: boolean;
}

export interface WorkspaceFileEntry {
  path: string;
  workspaceRelativePath?: string;
  name: string;
  size: number;
  mimeType: string;
  kind: "artifact" | "upload";
  updatedAt: string;
}

export interface WorkspaceTreeNode extends WorkspaceDir {
  conversations: Conversation[];
  defaultProfileId: string | null;
}

export interface WorkspaceTreeResponse {
  defaultWorkspaceId: string;
  workspaces: WorkspaceTreeNode[];
}

export interface SessionFilesResponse {
  workspace: WorkspaceDir;
  conversationId: string;
  sessionRootPath: string;
  files: WorkspaceFileEntry[];
}

export interface ConversationAttachment {
  id: string;
  workspaceId: string;
  conversationId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  relativePath: string;
  extractedText: string;
  createdAt: string;
}

const FORBIDDEN_FILENAME_CHARS = /[<>:"/\\|?*]/g;
const FORBIDDEN_SEGMENT_CHARS = /[<>:"|?*]/;
const MAX_FILENAME_LENGTH = 180;
const MAX_RELATIVE_PATH_LENGTH = 1024;

function hasControlChar(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 32 && code !== 127) out += input[i] ?? "";
  }
  return out;
}

export function sanitizeFileName(raw: string): string {
  if (typeof raw !== "string") throw new RuntimeError("invalid_file_name", 400);
  const withoutControls = stripControlChars(raw).trim();
  const segments = withoutControls.split(/[/\\]+/).filter((part) => part.length > 0);
  const base = segments.at(-1) ?? "";
  let cleaned = base
    .replace(FORBIDDEN_FILENAME_CHARS, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "file";
  if (cleaned.length > MAX_FILENAME_LENGTH) {
    const dotIndex = cleaned.lastIndexOf(".");
    const ext = dotIndex > 0 && cleaned.length - dotIndex <= 24 ? cleaned.slice(dotIndex) : "";
    const stemLimit = Math.max(1, MAX_FILENAME_LENGTH - ext.length);
    cleaned = `${cleaned.slice(0, stemLimit).replace(/[. ]+$/, "")}${ext}`;
  }
  return cleaned || "file";
}

export function sanitizeRelativePath(raw: string): string {
  if (typeof raw !== "string") throw new RuntimeError("workspace_path_forbidden", 403);
  if (hasControlChar(raw)) throw new RuntimeError("workspace_path_forbidden", 403);
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new RuntimeError("workspace_path_forbidden", 403);
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new RuntimeError("workspace_path_forbidden", 403);
  }
  const normalized = trimmed.replaceAll("\\", "/");
  const rawSegments = normalized.split("/");
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") throw new RuntimeError("workspace_path_forbidden", 403);
    if (segment.length > 255 || FORBIDDEN_SEGMENT_CHARS.test(segment)) {
      throw new RuntimeError("workspace_path_forbidden", 403);
    }
    cleanSegments.push(segment);
  }
  if (cleanSegments.length === 0) throw new RuntimeError("workspace_path_forbidden", 403);
  return cleanSegments.join("/");
}
