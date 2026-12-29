import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type ConversationAttachment,
  MAX_ATTACHMENT_BYTES,
  MAX_EXTRACTED_TEXT_CHARS,
  MAX_WORKSPACE_FILE_BYTES,
  RuntimeError,
  sanitizeFileName,
  sanitizeRelativePath,
  type WorkspaceDir,
  type WorkspaceFileEntry,
} from "@pba/contracts/workbench";
import { extractFileText, guessMimeType } from "./file-extract.ts";

const IGNORED_DIRECTORY_NAMES = new Set([".git", "node_modules"]);
const SAFE_SEGMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_LIST_DEPTH = 16;
const MAX_LIST_ENTRIES = 2000;

function isNodeError(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

function isWithinRoot(rootReal: string, candidate: string, allowEqual = false): boolean {
  const rel = relative(rootReal, candidate);
  if (rel === "") return allowEqual;
  return !rel.startsWith("..") && !isAbsolute(rel);
}

async function resolveCanonicalPath(targetPath: string): Promise<string> {
  const abs = resolve(targetPath);
  try {
    return await realpath(abs);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) throw error;
    const missingSegments: string[] = [];
    let cursor = abs;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      missingSegments.unshift(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
      cursor = parent;
      try {
        const ancestorReal = await realpath(cursor);
        return join(ancestorReal, ...missingSegments);
      } catch (innerError) {
        if (!isNodeError(innerError, "ENOENT")) throw innerError;
      }
    }
  }
}

async function atomicWriteFile(filePath: string, data: string | Buffer, mode = 0o600): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.tmp-${randomUUID()}`);
  try {
    await writeFile(tmpPath, data, { mode });
    await chmod(tmpPath, mode);
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

function assertSafeSegmentId(value: string, errorCode: string): string {
  if (typeof value !== "string" || !SAFE_SEGMENT_ID_PATTERN.test(value)) {
    throw new RuntimeError(errorCode, 400);
  }
  return value;
}

export async function resolveConfinedPath(rootPath: string, relativePath: string): Promise<string> {
  if (typeof rootPath !== "string" || !rootPath.trim() || rootPath.includes("\0")) {
    throw new RuntimeError("workspace_path_forbidden", 403);
  }
  const cleanRelative = sanitizeRelativePath(relativePath);
  const rootReal = await resolveCanonicalPath(rootPath);
  const segments = cleanRelative.split("/");

  let current = rootReal;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!segment) continue;
    const next = join(current, segment);
    if (!isWithinRoot(rootReal, next, false)) {
      throw new RuntimeError("workspace_path_forbidden", 403);
    }
    try {
      const entryStat = await lstat(next);
      if (entryStat.isSymbolicLink()) {
        let linkReal: string;
        try {
          linkReal = await realpath(next);
        } catch {
          throw new RuntimeError("workspace_path_forbidden", 403);
        }
        if (!isWithinRoot(rootReal, linkReal, true)) {
          throw new RuntimeError("workspace_path_forbidden", 403);
        }
        current = linkReal;
      } else {
        current = next;
      }
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      if (isNodeError(error, "ENOENT")) {
        const remaining = segments.slice(index);
        const finalCandidate = resolve(current, ...remaining);
        if (!isWithinRoot(rootReal, finalCandidate, false)) {
          throw new RuntimeError("workspace_path_forbidden", 403);
        }
        return finalCandidate;
      }
      throw error;
    }
  }

  if (!isWithinRoot(rootReal, current, false)) {
    throw new RuntimeError("workspace_path_forbidden", 403);
  }
  return current;
}

export interface WorkspaceRegistryOptions {
  dataDir: string;
  defaultWorkspaceId: string;
  defaultWorkspaceName?: string;
}

export interface CreateWorkspaceInput {
  name: string;
  rootPath?: string;
  id?: string;
}

function isValidWorkspaceDir(value: unknown): value is WorkspaceDir {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.name === "string" &&
    record.name.length > 0 &&
    typeof record.rootPath === "string" &&
    record.rootPath.length > 0 &&
    typeof record.createdAt === "string" &&
    (record.isDefault === undefined || typeof record.isDefault === "boolean")
  );
}

export class WorkspaceRegistry {
  readonly dataDir: string;
  readonly registryPath: string;
  readonly defaultWorkspaceId: string;
  readonly defaultWorkspaceName: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: WorkspaceRegistryOptions) {
    if (!options.dataDir.trim() || options.dataDir.includes("\0")) {
      throw new RuntimeError("invalid_workspace_path", 400);
    }
    this.dataDir = resolve(options.dataDir);
    this.registryPath = join(this.dataDir, "workspaces.json");
    this.defaultWorkspaceId = assertSafeSegmentId(options.defaultWorkspaceId, "invalid_workspace_id");
    this.defaultWorkspaceName = options.defaultWorkspaceName?.trim() || "Default Workspace";
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureLoaded(): Promise<WorkspaceDir[]> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const defaultRootRaw = join(this.dataDir, "workspaces", "default");
    await mkdir(defaultRootRaw, { recursive: true, mode: 0o700 });
    const defaultRoot = await realpath(defaultRootRaw);

    let items: WorkspaceDir[] = [];
    let dirty = false;
    try {
      const raw = await readFile(this.registryPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        items = parsed.filter(isValidWorkspaceDir);
      } else {
        dirty = true;
      }
    } catch (error) {
      if (!isNodeError(error, "ENOENT")) {
        dirty = true;
      } else {
        dirty = true;
      }
    }

    const hasDefault = items.some((entry) => entry.id === this.defaultWorkspaceId);
    if (!hasDefault) {
      items.unshift({
        id: this.defaultWorkspaceId,
        name: this.defaultWorkspaceName,
        rootPath: defaultRoot,
        createdAt: new Date().toISOString(),
        isDefault: true,
      });
      dirty = true;
    } else {
      items = items.map((entry) =>
        entry.id === this.defaultWorkspaceId ? { ...entry, isDefault: true } : entry,
      );
    }

    if (dirty) {
      await atomicWriteFile(this.registryPath, `${JSON.stringify(items, null, 2)}\n`, 0o600);
    }

    return items;
  }

  async list(): Promise<WorkspaceDir[]> {
    return this.runSerialized(async () => {
      const items = await this.ensureLoaded();
      return items.map((item) => ({ ...item }));
    });
  }

  async get(id: string): Promise<WorkspaceDir | null> {
    return this.runSerialized(async () => {
      const items = await this.ensureLoaded();
      const found = items.find((item) => item.id === id);
      return found ? { ...found } : null;
    });
  }

  async require(id: string): Promise<WorkspaceDir> {
    const found = await this.get(id);
    if (!found) throw new RuntimeError("workspace_not_found", 404);
    return found;
  }

  async create(input: CreateWorkspaceInput): Promise<WorkspaceDir> {
    return this.runSerialized(async () => {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > 120) {
        throw new RuntimeError("invalid_workspace_name", 400);
      }
      const id =
        input.id !== undefined ? assertSafeSegmentId(input.id, "invalid_workspace_id") : randomUUID();
      const items = await this.ensureLoaded();
      if (items.some((entry) => entry.id === id)) {
        throw new RuntimeError("workspace_already_exists", 409);
      }

      let targetRoot: string;
      if (input.rootPath !== undefined) {
        const rawRoot = input.rootPath.trim();
        if (!rawRoot || rawRoot.includes("\0") || !isAbsolute(rawRoot)) {
          throw new RuntimeError("invalid_workspace_path", 400);
        }
        const resolvedRoot = resolve(rawRoot);
        if (dirname(resolvedRoot) === resolvedRoot) {
          throw new RuntimeError("invalid_workspace_path", 400);
        }
        await mkdir(resolvedRoot, { recursive: true, mode: 0o700 });
        const rootStat = await stat(resolvedRoot);
        if (!rootStat.isDirectory()) {
          throw new RuntimeError("invalid_workspace_path", 400);
        }
        targetRoot = await realpath(resolvedRoot);
      } else {
        const managedRoot = join(this.dataDir, "workspaces", id);
        await mkdir(managedRoot, { recursive: true, mode: 0o700 });
        targetRoot = await realpath(managedRoot);
      }

      const created: WorkspaceDir = {
        id,
        name,
        rootPath: targetRoot,
        createdAt: new Date().toISOString(),
      };
      items.push(created);
      await atomicWriteFile(this.registryPath, `${JSON.stringify(items, null, 2)}\n`, 0o600);
      return { ...created };
    });
  }

  async rename(id: string, name: string): Promise<WorkspaceDir> {
    return this.runSerialized(async () => {
      const trimmed = typeof name === "string" ? name.trim() : "";
      if (!trimmed || trimmed.length > 120) {
        throw new RuntimeError("invalid_workspace_name", 400);
      }
      const items = await this.ensureLoaded();
      const index = items.findIndex((entry) => entry.id === id);
      if (index < 0) throw new RuntimeError("workspace_not_found", 404);
      const current = items[index];
      if (!current) throw new RuntimeError("workspace_not_found", 404);
      const updated: WorkspaceDir = { ...current, name: trimmed };
      items[index] = updated;
      await atomicWriteFile(this.registryPath, `${JSON.stringify(items, null, 2)}\n`, 0o600);
      return { ...updated };
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.runSerialized(async () => {
      const items = await this.ensureLoaded();
      const index = items.findIndex((entry) => entry.id === id);
      if (index < 0) throw new RuntimeError("workspace_not_found", 404);
      const target = items[index];
      if (!target || target.id === this.defaultWorkspaceId || target.isDefault) {
        throw new RuntimeError("cannot_remove_default_workspace", 400);
      }
      items.splice(index, 1);
      await atomicWriteFile(this.registryPath, `${JSON.stringify(items, null, 2)}\n`, 0o600);
      return true;
    });
  }

  async files(id: string): Promise<WorkspaceFiles> {
    const dir = await this.require(id);
    return new WorkspaceFiles(dir.rootPath, dir.id);
  }

  async sessionFiles(id: string, conversationId: string): Promise<SessionWorkspaceFiles> {
    const files = await this.files(id);
    return files.forConversation(conversationId);
  }
}

export interface SaveAttachmentInput {
  name: string;
  mimeType?: string;
  buffer: Buffer;
}

export interface ResolvedDownload {
  absolutePath: string;
  name: string;
  size: number;
  mimeType: string;
}

export interface ResolvedAttachmentPath extends ResolvedDownload {
  attachment: ConversationAttachment;
}

function isValidAttachment(value: unknown): value is ConversationAttachment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.id === "string" &&
    typeof row.workspaceId === "string" &&
    typeof row.conversationId === "string" &&
    typeof row.name === "string" &&
    typeof row.mimeType === "string" &&
    typeof row.size === "number" &&
    typeof row.sha256 === "string" &&
    typeof row.relativePath === "string" &&
    typeof row.extractedText === "string" &&
    typeof row.createdAt === "string"
  );
}

export interface ListWorkspaceFilesOptions {
  scope?: "all" | "legacy";
}

export interface WrittenArtifact {
  path: string;
  workspaceRelativePath: string;
  size: number;
  absolutePath: string;
}

async function readBoundedTextFromPath(absolutePath: string, offset: number, limit: number): Promise<string> {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new RuntimeError("invalid_read_offset", 400);
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RuntimeError("invalid_read_limit", 400);
  }
  const boundedLimit = Math.min(limit, MAX_EXTRACTED_TEXT_CHARS);
  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(absolutePath);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) throw new RuntimeError("workspace_file_not_found", 404);
    throw error;
  }
  if (!fileStat.isFile()) throw new RuntimeError("workspace_file_not_found", 404);
  if (fileStat.size > MAX_ATTACHMENT_BYTES) {
    throw new RuntimeError("workspace_file_too_large", 413);
  }

  const buffer = await readFile(absolutePath);
  const ext = extname(absolutePath).toLowerCase();
  const textContent =
    ext === ".pdf" || ext === ".docx"
      ? await extractFileText(buffer, absolutePath, guessMimeType(absolutePath))
      : buffer.toString("utf8");
  return textContent.slice(offset, offset + boundedLimit);
}

async function resolveDownloadFromPath(absolutePath: string): Promise<ResolvedDownload> {
  let fileStat: Awaited<ReturnType<typeof stat>>;
  try {
    fileStat = await stat(absolutePath);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) throw new RuntimeError("workspace_file_not_found", 404);
    throw error;
  }
  if (!fileStat.isFile()) throw new RuntimeError("workspace_file_not_found", 404);
  const name = absolutePath.split(sep).at(-1) ?? "file";
  return {
    absolutePath,
    name,
    size: fileStat.size,
    mimeType: guessMimeType(name),
  };
}

export class WorkspaceFiles {
  readonly rootPath: string;
  readonly workspaceId: string;
  private readonly manifestQueues = new Map<string, Promise<unknown>>();

  constructor(rootPath: string, workspaceId = "default") {
    if (typeof rootPath !== "string" || !rootPath.trim() || rootPath.includes("\0")) {
      throw new RuntimeError("invalid_workspace_path", 400);
    }
    this.rootPath = resolve(rootPath);
    this.workspaceId = workspaceId;
  }

  forConversation(conversationId: string): SessionWorkspaceFiles {
    return new SessionWorkspaceFiles(this, conversationId);
  }

  private runManifestSerialized<T>(conversationId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.manifestQueues.get(conversationId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const cleanup = next.then(
      () => undefined,
      () => undefined,
    );
    this.manifestQueues.set(conversationId, cleanup);
    return next;
  }

  private async ensureRoot(): Promise<string> {
    await mkdir(this.rootPath, { recursive: true, mode: 0o700 });
    return realpath(this.rootPath);
  }

  async writeArtifact(
    relativePath: string,
    content: string,
  ): Promise<{ path: string; size: number; absolutePath: string }> {
    if (typeof content !== "string") {
      throw new RuntimeError("invalid_workspace_file_content", 400);
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_WORKSPACE_FILE_BYTES) {
      throw new RuntimeError("workspace_file_too_large", 413);
    }
    let cleanPath = sanitizeRelativePath(relativePath);
    if (!cleanPath.includes("/")) {
      cleanPath = `artifacts/${cleanPath}`;
    }
    if (cleanPath === "uploads" || cleanPath.startsWith("uploads/")) {
      throw new RuntimeError("workspace_uploads_readonly", 403);
    }
    await this.ensureRoot();
    const absolutePath = await resolveConfinedPath(this.rootPath, cleanPath);
    await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
    const verifiedPath = await resolveConfinedPath(this.rootPath, cleanPath);
    await atomicWriteFile(verifiedPath, content, 0o600);
    return { path: cleanPath, size: bytes, absolutePath: verifiedPath };
  }

  async listFiles(subdir?: string, options?: ListWorkspaceFilesOptions): Promise<WorkspaceFileEntry[]> {
    const scope = options?.scope ?? "all";
    let rootReal: string;
    try {
      rootReal = await realpath(this.rootPath);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return [];
      throw error;
    }

    let startDir = rootReal;
    if (subdir !== undefined && subdir.trim() !== "") {
      const cleanSubdir = sanitizeRelativePath(subdir);
      if (
        scope === "legacy" &&
        (cleanSubdir === "sessions" ||
          cleanSubdir.startsWith("sessions/") ||
          cleanSubdir === "uploads" ||
          cleanSubdir.startsWith("uploads/"))
      ) {
        return [];
      }
      startDir = await resolveConfinedPath(rootReal, cleanSubdir);
    }

    const entries: WorkspaceFileEntry[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_LIST_DEPTH || entries.length >= MAX_LIST_ENTRIES) return;
      let dirEntries: Dirent[];
      try {
        dirEntries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) return;
        throw error;
      }
      for (const entry of dirEntries) {
        if (entries.length >= MAX_LIST_ENTRIES) break;
        const name = String(entry.name);
        if (name.startsWith(".") || IGNORED_DIRECTORY_NAMES.has(name)) continue;
        if (
          scope === "legacy" &&
          depth === 0 &&
          startDir === rootReal &&
          (name === "sessions" || name === "uploads")
        ) {
          continue;
        }
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(dir, name);
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const relPosix = relative(rootReal, fullPath).split(sep).join("/");
        if (/^uploads\/[^/]+\/manifest\.json$/.test(relPosix)) continue;
        let fileStat: Awaited<ReturnType<typeof stat>>;
        try {
          fileStat = await stat(fullPath);
        } catch (error) {
          if (isNodeError(error, "ENOENT")) continue;
          throw error;
        }
        entries.push({
          path: relPosix,
          workspaceRelativePath: relPosix,
          name,
          size: fileStat.size,
          mimeType: guessMimeType(name),
          kind: relPosix.startsWith("uploads/") ? "upload" : "artifact",
          updatedAt: fileStat.mtime.toISOString(),
        });
      }
    };

    await walk(startDir, 0);
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return entries;
  }

  async readTextFile(relativePath: string, offset = 0, limit = 8000): Promise<string> {
    const absolutePath = await resolveConfinedPath(this.rootPath, relativePath);
    return readBoundedTextFromPath(absolutePath, offset, limit);
  }

  async resolveDownload(relativePath: string): Promise<ResolvedDownload> {
    const absolutePath = await resolveConfinedPath(this.rootPath, relativePath);
    return resolveDownloadFromPath(absolutePath);
  }

  private manifestRelativePath(conversationId: string): string {
    const safeConversationId = assertSafeSegmentId(conversationId, "invalid_conversation_id");
    return `uploads/${safeConversationId}/manifest.json`;
  }

  private async readManifest(conversationId: string): Promise<ConversationAttachment[]> {
    const manifestRel = this.manifestRelativePath(conversationId);
    const manifestAbs = await resolveConfinedPath(this.rootPath, manifestRel);
    try {
      const raw = await readFile(manifestAbs, "utf8");
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(isValidAttachment) : [];
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return [];
      return [];
    }
  }

  async saveAttachment(conversationId: string, input: SaveAttachmentInput): Promise<ConversationAttachment> {
    const safeConversationId = assertSafeSegmentId(conversationId, "invalid_conversation_id");
    if (!Buffer.isBuffer(input.buffer)) {
      throw new RuntimeError("invalid_attachment_buffer", 400);
    }
    if (input.buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new RuntimeError("attachment_too_large", 413);
    }
    const safeName = sanitizeFileName(input.name);
    const mimeType = input.mimeType?.trim() || guessMimeType(safeName);
    const id = randomUUID();
    const sha256 = createHash("sha256").update(input.buffer).digest("hex");
    const extractedText = await extractFileText(input.buffer, safeName, mimeType);
    const relativePath = `uploads/${safeConversationId}/${id}-${safeName}`;

    await this.ensureRoot();
    const absolutePath = await resolveConfinedPath(this.rootPath, relativePath);
    await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
    const verifiedPath = await resolveConfinedPath(this.rootPath, relativePath);
    await atomicWriteFile(verifiedPath, input.buffer, 0o600);

    const attachment: ConversationAttachment = {
      id,
      workspaceId: this.workspaceId,
      conversationId: safeConversationId,
      name: safeName,
      mimeType,
      size: input.buffer.length,
      sha256,
      relativePath,
      extractedText,
      createdAt: new Date().toISOString(),
    };

    await this.runManifestSerialized(safeConversationId, async () => {
      const existing = await this.readManifest(safeConversationId);
      existing.push(attachment);
      const manifestAbs = await resolveConfinedPath(
        this.rootPath,
        this.manifestRelativePath(safeConversationId),
      );
      await atomicWriteFile(manifestAbs, `${JSON.stringify(existing, null, 2)}\n`, 0o600);
    });

    return { ...attachment };
  }

  async listAttachments(conversationId: string): Promise<ConversationAttachment[]> {
    const safeConversationId = assertSafeSegmentId(conversationId, "invalid_conversation_id");
    return this.runManifestSerialized(safeConversationId, async () => {
      const items = await this.readManifest(safeConversationId);
      return items.map((item) => ({ ...item }));
    });
  }

  async deleteAttachment(conversationId: string, attachmentId: string): Promise<boolean> {
    const safeConversationId = assertSafeSegmentId(conversationId, "invalid_conversation_id");
    const safeAttachmentId = assertSafeSegmentId(attachmentId, "invalid_attachment_id");
    return this.runManifestSerialized(safeConversationId, async () => {
      const existing = await this.readManifest(safeConversationId);
      const index = existing.findIndex((item) => item.id === safeAttachmentId);
      if (index < 0) return false;
      const [removed] = existing.splice(index, 1);
      if (removed) {
        const binaryPath = await resolveConfinedPath(this.rootPath, removed.relativePath);
        await unlink(binaryPath).catch((error) => {
          if (!isNodeError(error, "ENOENT")) throw error;
        });
      }
      const manifestAbs = await resolveConfinedPath(
        this.rootPath,
        this.manifestRelativePath(safeConversationId),
      );
      await atomicWriteFile(manifestAbs, `${JSON.stringify(existing, null, 2)}\n`, 0o600);
      return true;
    });
  }

  async resolveAttachmentPath(
    conversationId: string,
    attachmentId: string,
  ): Promise<ResolvedAttachmentPath | null> {
    const safeConversationId = assertSafeSegmentId(conversationId, "invalid_conversation_id");
    const safeAttachmentId = assertSafeSegmentId(attachmentId, "invalid_attachment_id");
    const items = await this.listAttachments(safeConversationId);
    const attachment = items.find((item) => item.id === safeAttachmentId);
    if (!attachment) return null;
    const absolutePath = await resolveConfinedPath(this.rootPath, attachment.relativePath);
    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = await stat(absolutePath);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return null;
      throw error;
    }
    if (!fileStat.isFile()) return null;
    return {
      absolutePath,
      name: attachment.name,
      size: fileStat.size,
      mimeType: attachment.mimeType,
      attachment,
    };
  }
}

export class SessionWorkspaceFiles {
  readonly workspaceFiles: WorkspaceFiles;
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly workspaceRootPath: string;
  readonly sessionRootPath: string;
  readonly uploadsRootPath: string;

  constructor(workspaceFiles: WorkspaceFiles, conversationId: string) {
    this.workspaceFiles = workspaceFiles;
    this.workspaceId = workspaceFiles.workspaceId;
    this.conversationId = assertSafeSegmentId(conversationId, "invalid_conversation_id");
    this.workspaceRootPath = workspaceFiles.rootPath;
    this.sessionRootPath = join(workspaceFiles.rootPath, "sessions", this.conversationId);
    this.uploadsRootPath = join(workspaceFiles.rootPath, "uploads", this.conversationId);
  }

  private normalizeArtifactPath(cleanPath: string): string {
    const ownSessionPrefix = `sessions/${this.conversationId}/`;
    if (cleanPath === "sessions" || cleanPath === `sessions/${this.conversationId}`) {
      throw new RuntimeError("workspace_path_forbidden", 403);
    }
    if (cleanPath.startsWith("sessions/")) {
      if (!cleanPath.startsWith(ownSessionPrefix)) {
        throw new RuntimeError("workspace_path_forbidden", 403);
      }
      const stripped = cleanPath.slice(ownSessionPrefix.length);
      if (!stripped) throw new RuntimeError("workspace_path_forbidden", 403);
      return stripped;
    }
    return cleanPath;
  }

  private async resolveSessionPath(relativePath: string): Promise<{
    kind: "artifact" | "upload";
    absolutePath: string;
    path: string;
    workspaceRelativePath: string;
  }> {
    const cleanPath = sanitizeRelativePath(relativePath);
    if (cleanPath === "uploads" || cleanPath.startsWith("uploads/")) {
      let rest = cleanPath.slice("uploads/".length);
      if (!rest) throw new RuntimeError("workspace_path_forbidden", 403);
      const ownPrefix = `${this.conversationId}/`;
      if (rest.startsWith(ownPrefix)) {
        rest = rest.slice(ownPrefix.length);
      }
      if (!rest || rest.includes("/") || rest === "manifest.json") {
        throw new RuntimeError("workspace_path_forbidden", 403);
      }
      const absolutePath = await resolveConfinedPath(this.uploadsRootPath, rest);
      return {
        kind: "upload",
        absolutePath,
        path: `uploads/${rest}`,
        workspaceRelativePath: `uploads/${this.conversationId}/${rest}`,
      };
    }

    const artifactRel = this.normalizeArtifactPath(cleanPath);
    const absolutePath = await resolveConfinedPath(this.sessionRootPath, artifactRel);
    return {
      kind: "artifact",
      absolutePath,
      path: artifactRel,
      workspaceRelativePath: `sessions/${this.conversationId}/${artifactRel}`,
    };
  }

  async writeArtifact(relativePath: string, content: string): Promise<WrittenArtifact> {
    if (typeof content !== "string") {
      throw new RuntimeError("invalid_workspace_file_content", 400);
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > MAX_WORKSPACE_FILE_BYTES) {
      throw new RuntimeError("workspace_file_too_large", 413);
    }
    let cleanPath = sanitizeRelativePath(relativePath);
    if (!cleanPath.includes("/")) {
      cleanPath = `artifacts/${cleanPath}`;
    }
    if (cleanPath === "uploads" || cleanPath.startsWith("uploads/")) {
      throw new RuntimeError("workspace_uploads_readonly", 403);
    }
    if (cleanPath === "sessions" || cleanPath.startsWith("sessions/")) {
      throw new RuntimeError("workspace_path_forbidden", 403);
    }
    await mkdir(this.sessionRootPath, { recursive: true, mode: 0o700 });
    const absolutePath = await resolveConfinedPath(this.sessionRootPath, cleanPath);
    await mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
    const verifiedPath = await resolveConfinedPath(this.sessionRootPath, cleanPath);
    await atomicWriteFile(verifiedPath, content, 0o600);
    return {
      path: cleanPath,
      workspaceRelativePath: `sessions/${this.conversationId}/${cleanPath}`,
      size: bytes,
      absolutePath: verifiedPath,
    };
  }

  private async collectEntries(
    rootDir: string,
    subdir: string | undefined,
    kind: "artifact" | "upload",
    pathPrefix: string,
    workspacePrefix: string,
    skipManifest: boolean,
    entries: WorkspaceFileEntry[],
  ): Promise<void> {
    let rootReal: string;
    try {
      rootReal = await realpath(rootDir);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return;
      throw error;
    }

    const startDir = subdir ? await resolveConfinedPath(rootReal, subdir) : rootReal;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > MAX_LIST_DEPTH || entries.length >= MAX_LIST_ENTRIES) return;
      let dirEntries: Dirent[];
      try {
        dirEntries = await readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) return;
        throw error;
      }
      for (const entry of dirEntries) {
        if (entries.length >= MAX_LIST_ENTRIES) break;
        const name = String(entry.name);
        if (name.startsWith(".") || IGNORED_DIRECTORY_NAMES.has(name)) continue;
        if (entry.isSymbolicLink()) continue;
        const fullPath = join(dir, name);
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const relPosix = relative(rootReal, fullPath).split(sep).join("/");
        if (skipManifest && relPosix === "manifest.json") continue;
        let fileStat: Awaited<ReturnType<typeof stat>>;
        try {
          fileStat = await stat(fullPath);
        } catch (error) {
          if (isNodeError(error, "ENOENT")) continue;
          throw error;
        }
        entries.push({
          path: pathPrefix ? `${pathPrefix}/${relPosix}` : relPosix,
          workspaceRelativePath: `${workspacePrefix}/${relPosix}`,
          name,
          size: fileStat.size,
          mimeType: guessMimeType(name),
          kind,
          updatedAt: fileStat.mtime.toISOString(),
        });
      }
    };

    await walk(startDir, 0);
  }

  async listFiles(subdir?: string): Promise<WorkspaceFileEntry[]> {
    const entries: WorkspaceFileEntry[] = [];
    const sessionWorkspacePrefix = `sessions/${this.conversationId}`;
    const uploadsWorkspacePrefix = `uploads/${this.conversationId}`;

    if (subdir !== undefined && subdir.trim() !== "") {
      const cleanSub = sanitizeRelativePath(subdir);
      if (cleanSub === "uploads" || cleanSub === uploadsWorkspacePrefix) {
        await this.collectEntries(
          this.uploadsRootPath,
          undefined,
          "upload",
          "uploads",
          uploadsWorkspacePrefix,
          true,
          entries,
        );
      } else if (cleanSub.startsWith("uploads/")) {
        throw new RuntimeError("workspace_path_forbidden", 403);
      } else if (cleanSub === sessionWorkspacePrefix) {
        await this.collectEntries(
          this.sessionRootPath,
          undefined,
          "artifact",
          "",
          sessionWorkspacePrefix,
          false,
          entries,
        );
      } else {
        const artifactSub = this.normalizeArtifactPath(cleanSub);
        await this.collectEntries(
          this.sessionRootPath,
          artifactSub,
          "artifact",
          "",
          sessionWorkspacePrefix,
          false,
          entries,
        );
      }
    } else {
      await this.collectEntries(
        this.sessionRootPath,
        undefined,
        "artifact",
        "",
        sessionWorkspacePrefix,
        false,
        entries,
      );
      await this.collectEntries(
        this.uploadsRootPath,
        undefined,
        "upload",
        "uploads",
        uploadsWorkspacePrefix,
        true,
        entries,
      );
    }

    entries.sort((a, b) => a.path.localeCompare(b.path));
    return entries;
  }

  async readTextFile(relativePath: string, offset = 0, limit = 8000): Promise<string> {
    const resolved = await this.resolveSessionPath(relativePath);
    return readBoundedTextFromPath(resolved.absolutePath, offset, limit);
  }

  async resolveDownload(relativePath: string): Promise<ResolvedDownload> {
    const resolved = await this.resolveSessionPath(relativePath);
    return resolveDownloadFromPath(resolved.absolutePath);
  }

  async deleteArtifact(relativePath: string): Promise<boolean> {
    const cleanPath = sanitizeRelativePath(relativePath);
    if (cleanPath === "uploads" || cleanPath.startsWith("uploads/")) {
      throw new RuntimeError("workspace_uploads_readonly", 403);
    }
    const artifactRel = this.normalizeArtifactPath(cleanPath);
    const absolutePath = await resolveConfinedPath(this.sessionRootPath, artifactRel);
    let fileStat: Awaited<ReturnType<typeof stat>>;
    try {
      fileStat = await stat(absolutePath);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) return false;
      throw error;
    }
    if (!fileStat.isFile()) throw new RuntimeError("workspace_file_not_found", 404);
    await unlink(absolutePath);
    return true;
  }

  saveAttachment(input: SaveAttachmentInput): Promise<ConversationAttachment> {
    return this.workspaceFiles.saveAttachment(this.conversationId, input);
  }

  listAttachments(): Promise<ConversationAttachment[]> {
    return this.workspaceFiles.listAttachments(this.conversationId);
  }

  deleteAttachment(attachmentId: string): Promise<boolean> {
    return this.workspaceFiles.deleteAttachment(this.conversationId, attachmentId);
  }

  resolveAttachmentPath(attachmentId: string): Promise<ResolvedAttachmentPath | null> {
    return this.workspaceFiles.resolveAttachmentPath(this.conversationId, attachmentId);
  }
}
