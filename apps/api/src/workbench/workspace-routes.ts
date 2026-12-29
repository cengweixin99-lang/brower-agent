import { createReadStream } from "node:fs";
import {
  type Conversation,
  parseMeta,
  RuntimeError,
  record,
  type SessionFilesResponse,
  text,
  uuid,
  type WorkspaceTreeNode,
  type WorkspaceTreeResponse,
} from "@pba/contracts/workbench";
import type { Runtime, WorkspaceRegistry } from "@pba/runtime";
import type { FastifyInstance, FastifyReply } from "fastify";

const UNSAFE_INLINE_MIME_TYPES = new Set([
  "text/html",
  "image/svg+xml",
  "application/javascript",
  "text/javascript",
  "application/xhtml+xml",
]);

function safeDownloadMimeType(mimeType: string): string {
  const normalized = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "application/octet-stream";
  return UNSAFE_INLINE_MIME_TYPES.has(normalized) ? "application/octet-stream" : mimeType;
}

function safeDownloadDisposition(name: string): string {
  const ascii =
    name
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\;\r\n]/g, "_")
      .trim() || "download";
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function sendDownloadStream(
  reply: FastifyReply,
  download: { absolutePath: string; name: string; size: number; mimeType: string },
) {
  reply.header("content-disposition", safeDownloadDisposition(download.name));
  reply.header("content-type", safeDownloadMimeType(download.mimeType));
  reply.header("x-content-type-options", "nosniff");
  reply.header("cache-control", "no-store");
  reply.header("content-length", String(download.size));
  return reply.send(createReadStream(download.absolutePath));
}

type ArchivedFilter = "all" | "active" | "archived";

function parseArchivedFilter(raw: unknown): ArchivedFilter {
  if (raw === undefined || raw === null || raw === "" || raw === "all") return "all";
  if (raw === "false" || raw === "0" || raw === "active") return "active";
  if (raw === "true" || raw === "1" || raw === "archived") return "archived";
  throw new RuntimeError("invalid_archived_filter", 400);
}

function filterConversationsByArchived(
  conversations: readonly Conversation[],
  filter: ArchivedFilter,
): Conversation[] {
  if (filter === "active") return conversations.filter((c) => !c.archived);
  if (filter === "archived") return conversations.filter((c) => c.archived);
  return [...conversations];
}

function parseListScope(raw: unknown): "all" | "legacy" {
  if (raw === undefined || raw === null || raw === "" || raw === "all") return "all";
  if (raw === "legacy") return "legacy";
  throw new RuntimeError("invalid_workspace_files_scope", 400);
}

async function ensureDefaultProfileId(wsRuntime: Runtime): Promise<string> {
  const profiles = await wsRuntime.profiles();
  if (profiles[0]) return profiles[0].id;
  return wsRuntime.createProfile({ commandId: wsRuntime.newId(), expectedVersion: 0 }, "默认身份");
}

async function createConversationForRuntime(
  wsRuntime: Runtime,
  body: Record<string, unknown>,
): Promise<{ id: string }> {
  const meta = parseMeta(body);
  const profileId =
    body.profileId !== undefined && body.profileId !== null && body.profileId !== ""
      ? uuid(body.profileId)
      : await ensureDefaultProfileId(wsRuntime);

  let title: string;
  if (
    body.title === undefined ||
    body.title === null ||
    (typeof body.title === "string" && !body.title.trim())
  ) {
    const existing = await wsRuntime.conversations();
    title = `对话 ${existing.length + 1}`;
  } else {
    title = text(body.title, 200).trim();
  }

  return {
    id: await wsRuntime.createConversation(meta, profileId, title),
  };
}

export interface WorkspaceRoutesDeps {
  runtime: Runtime;
  registry?: WorkspaceRegistry;
  runtimeFor: (workspaceId?: string) => Promise<Runtime>;
  resolveRequestRuntime: (request: { headers: Record<string, unknown>; query: unknown }) => Promise<Runtime>;
}

export function registerWorkspaceRoutes(server: FastifyInstance, deps: WorkspaceRoutesDeps) {
  const { runtime, registry, runtimeFor, resolveRequestRuntime } = deps;

  server.get<{ Querystring: { archived?: string } }>("/workspaces/tree", async (request) => {
    const filter = parseArchivedFilter(request.query?.archived);
    if (!registry) {
      const conversations = filterConversationsByArchived(await runtime.conversations(), filter);
      const profiles = await runtime.profiles();
      return {
        defaultWorkspaceId: runtime.workspaceId,
        workspaces: [
          {
            id: runtime.workspaceId,
            name: "Default Workspace",
            rootPath: "",
            createdAt: "",
            isDefault: true,
            conversations,
            defaultProfileId: profiles[0]?.id ?? null,
          },
        ],
      } satisfies WorkspaceTreeResponse;
    }

    const workspaces = await registry.list();
    const nodes: WorkspaceTreeNode[] = [];
    for (const workspace of workspaces) {
      const wsRuntime = await runtimeFor(workspace.id);
      const conversations = filterConversationsByArchived(await wsRuntime.conversations(), filter);
      const profiles = await wsRuntime.profiles();
      nodes.push({
        ...workspace,
        conversations,
        defaultProfileId: profiles[0]?.id ?? null,
      });
    }
    return {
      defaultWorkspaceId: registry.defaultWorkspaceId,
      workspaces: nodes,
    } satisfies WorkspaceTreeResponse;
  });

  const handleWorkspaceRename = async (request: { params: { id: string }; body: unknown }) => {
    if (!registry) throw new RuntimeError("workspace_registry_unavailable", 501);
    const id = text(request.params.id, 128).trim();
    const body = record(request.body);
    const name = text(body.name, 120).trim();
    return registry.rename(id, name);
  };

  server.patch<{ Params: { id: string } }>("/workspaces/:id", handleWorkspaceRename);
  server.post<{ Params: { id: string } }>("/workspaces/:id/rename", handleWorkspaceRename);

  server.post<{ Params: { id: string } }>("/workspaces/:id/conversations", async (request) => {
    const workspaceId = text(request.params.id, 128).trim();
    const wsRuntime = await runtimeFor(workspaceId);
    const body = record(request.body);
    return createConversationForRuntime(wsRuntime, body);
  });

  server.get<{
    Params: { id: string };
    Querystring: { subdir?: string; conversationId?: string; scope?: string };
  }>("/workspaces/:id/files", async (request) => {
    if (!registry) throw new RuntimeError("workspace_registry_unavailable", 501);
    const id = text(request.params.id, 128).trim();
    const workspace = await registry.require(id);
    const subdir =
      typeof request.query?.subdir === "string" && request.query.subdir.trim()
        ? request.query.subdir.trim()
        : undefined;
    const rawConversationId =
      typeof request.query?.conversationId === "string" && request.query.conversationId.trim()
        ? request.query.conversationId.trim()
        : undefined;
    const wsFiles = await registry.files(workspace.id);
    if (rawConversationId) {
      const conversationId = uuid(rawConversationId);
      const wsRuntime = await runtimeFor(workspace.id);
      await wsRuntime.view(conversationId);
      const sessionFiles = wsFiles.forConversation(conversationId);
      return {
        workspace,
        conversationId,
        sessionRootPath: sessionFiles.sessionRootPath,
        files: await sessionFiles.listFiles(subdir),
      } satisfies SessionFilesResponse;
    }
    const scope = parseListScope(request.query?.scope);
    return { workspace, files: await wsFiles.listFiles(subdir, { scope }) };
  });

  server.get<{
    Params: { id: string };
    Querystring: { path?: string; conversationId?: string };
  }>("/workspaces/:id/files/download", async (request, reply) => {
    if (!registry) throw new RuntimeError("workspace_registry_unavailable", 501);
    const id = text(request.params.id, 128).trim();
    const relPath = typeof request.query?.path === "string" ? request.query.path : "";
    if (!relPath.trim()) throw new RuntimeError("invalid_workspace_path", 400);
    const rawConversationId =
      typeof request.query?.conversationId === "string" && request.query.conversationId.trim()
        ? request.query.conversationId.trim()
        : undefined;
    const wsFiles = await registry.files(id);
    if (rawConversationId) {
      const conversationId = uuid(rawConversationId);
      const wsRuntime = await runtimeFor(id);
      await wsRuntime.view(conversationId);
      const download = await wsFiles.forConversation(conversationId).resolveDownload(relPath);
      return sendDownloadStream(reply, download);
    }
    const download = await wsFiles.resolveDownload(relPath);
    return sendDownloadStream(reply, download);
  });

  server.get<{ Querystring: { archived?: string } }>("/conversations", async (request) => {
    const activeRuntime = await resolveRequestRuntime(request);
    const filter = parseArchivedFilter(request.query?.archived);
    return filterConversationsByArchived(await activeRuntime.conversations(), filter);
  });

  server.post("/conversations", async (request) => {
    const body = record(request.body);
    const bodyWorkspaceId =
      typeof body.workspaceId === "string" && body.workspaceId.trim() ? body.workspaceId.trim() : undefined;
    const activeRuntime = bodyWorkspaceId
      ? await runtimeFor(bodyWorkspaceId)
      : await resolveRequestRuntime(request);
    return createConversationForRuntime(activeRuntime, body);
  });

  server.get<{ Params: { id: string }; Querystring: { subdir?: string } }>(
    "/conversations/:id/files",
    async (request) => {
      if (!registry) throw new RuntimeError("workspace_registry_unavailable", 501);
      const activeRuntime = await resolveRequestRuntime(request);
      const id = uuid(request.params.id);
      await activeRuntime.view(id);
      const workspace = await registry.require(activeRuntime.workspaceId);
      const subdir =
        typeof request.query?.subdir === "string" && request.query.subdir.trim()
          ? request.query.subdir.trim()
          : undefined;
      const sessionFiles = (await registry.files(workspace.id)).forConversation(id);
      return {
        workspace,
        conversationId: id,
        sessionRootPath: sessionFiles.sessionRootPath,
        files: await sessionFiles.listFiles(subdir),
      } satisfies SessionFilesResponse;
    },
  );

  server.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    "/conversations/:id/files/download",
    async (request, reply) => {
      if (!registry) throw new RuntimeError("workspace_registry_unavailable", 501);
      const activeRuntime = await resolveRequestRuntime(request);
      const id = uuid(request.params.id);
      await activeRuntime.view(id);
      const relPath = typeof request.query?.path === "string" ? request.query.path : "";
      if (!relPath.trim()) throw new RuntimeError("invalid_workspace_path", 400);
      const sessionFiles = (await registry.files(activeRuntime.workspaceId)).forConversation(id);
      const download = await sessionFiles.resolveDownload(relPath);
      return sendDownloadStream(reply, download);
    },
  );

  server.delete<{ Params: { id: string }; Querystring: { path?: string } }>(
    "/conversations/:id/files",
    async (request) => {
      if (!registry) throw new RuntimeError("workspace_registry_unavailable", 501);
      const activeRuntime = await resolveRequestRuntime(request);
      const id = uuid(request.params.id);
      await activeRuntime.view(id);
      const relPath = typeof request.query?.path === "string" ? request.query.path : "";
      if (!relPath.trim()) throw new RuntimeError("invalid_workspace_path", 400);
      const sessionFiles = (await registry.files(activeRuntime.workspaceId)).forConversation(id);
      const deleted = await sessionFiles.deleteArtifact(relPath);
      if (!deleted) throw new RuntimeError("workspace_file_not_found", 404);
      return { ok: true };
    },
  );
}
