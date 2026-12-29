import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply } from "fastify";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".webp": "image/webp",
  ".map": "application/json; charset=utf-8",
};

export function resolveContainedPath(baseDir: string, relativePath: string): string | null {
  if (!relativePath) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(relativePath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) return null;
  const trimmed = decoded.replace(/^\/+/, "");
  if (!trimmed) return null;
  const resolvedBase = path.resolve(baseDir);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  const candidate = path.resolve(resolvedBase, trimmed);
  if (!candidate.startsWith(prefix)) return null;
  return candidate;
}

async function readContainedFile(
  baseDir: string,
  relativePath: string,
): Promise<{ content: Buffer; mimeType: string } | null> {
  const candidate = resolveContainedPath(baseDir, relativePath);
  if (!candidate) return null;
  try {
    const realBase = await realpath(baseDir);
    const realPrefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
    const realTarget = await realpath(candidate);
    if (!realTarget.startsWith(realPrefix)) return null;
    const info = await stat(realTarget);
    if (!info.isFile()) return null;
    const ext = path.extname(realTarget).toLowerCase();
    const mimeType = MIME_TYPES[ext] ?? "application/octet-stream";
    const content = await readFile(realTarget);
    return { content, mimeType };
  } catch {
    return null;
  }
}

export function registerStaticUi(server: FastifyInstance, staticDir: string): void {
  const rootDir = path.resolve(staticDir);
  const assetsDir = path.join(rootDir, "assets");
  const iconsDir = path.join(rootDir, "icons");
  const fontsDir = path.join(rootDir, "fonts");

  const serveIndex = async (reply: FastifyReply) => {
    const file = await readContainedFile(rootDir, "index.html");
    if (!file) return reply.code(404).send({ error: "static_ui_not_found" });
    return reply.header("cache-control", "no-cache").type(file.mimeType).send(file.content);
  };

  server.get("/", async (_request, reply) => serveIndex(reply));
  server.get("/workbench", async (_request, reply) => serveIndex(reply));
  server.get("/workbench/*", async (_request, reply) => serveIndex(reply));
  server.get<{ Params: { "*": string } }>("/assets/*", async (request, reply) => {
    const file = await readContainedFile(assetsDir, request.params["*"]);
    if (!file) return reply.code(404).send({ error: "asset_not_found" });
    return reply
      .header("cache-control", "public, max-age=31536000, immutable")
      .type(file.mimeType)
      .send(file.content);
  });
  server.get<{ Params: { "*": string } }>("/icons/*", async (request, reply) => {
    const file = await readContainedFile(iconsDir, request.params["*"]);
    if (!file) return reply.code(404).send({ error: "asset_not_found" });
    return reply.header("cache-control", "public, max-age=86400").type(file.mimeType).send(file.content);
  });
  server.get<{ Params: { "*": string } }>("/fonts/*", async (request, reply) => {
    const file = await readContainedFile(fontsDir, request.params["*"]);
    if (!file) return reply.code(404).send({ error: "asset_not_found" });
    return reply
      .header("cache-control", "public, max-age=31536000, immutable")
      .type(file.mimeType)
      .send(file.content);
  });
  server.get("/favicon.ico", async (_request, reply) => {
    const file = await readContainedFile(rootDir, "favicon.ico");
    if (!file) return reply.code(404).send({ error: "not_found" });
    return reply.header("cache-control", "public, max-age=86400").type(file.mimeType).send(file.content);
  });
}
