import { randomUUID } from "node:crypto";
import path from "node:path";
import { createWorkbenchStore, WorkbenchStore } from "@pba/persistence/workbench";
import { Runtime, WorkspaceRegistry } from "@pba/runtime";
import { claimLocalOwner } from "./ownership.ts";
import { WorkspacePages } from "./pages.ts";
import { type GatewayBoundary, gatewayServer } from "./server.ts";

export async function runGateway(boundary?: GatewayBoundary) {
  const schema = process.env.PBA_WORKBENCH_SCHEMA ?? "wb_local";
  const store = createWorkbenchStore(process.env, schema);
  await store.initialize();
  let releaseOwner: (() => void) | null = null;
  if (store instanceof WorkbenchStore) {
    // Hold a process-lifetime lock. A second gateway cannot attach to the same profile data.
    const owner = await store.pool.connect();
    owner.on("error", () => {
      // Fence immediately, including startup: losing the ownership lock must not
      // leave a live browser executor beside its replacement.
      process.exit(1);
    });
    const lock = await owner.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext($1), 101) AS ok", [
      schema,
    ]);
    if (!lock.rows[0]?.ok) throw new Error("Workbench gateway already running");
    releaseOwner = () => owner.release();
  }
  const defaultWorkspaceId = process.env.PBA_WORKSPACE_ID ?? "00000000-0000-4000-8000-000000000001";
  const runtime = new Runtime(store, defaultWorkspaceId, randomUUID);
  const projectRoot = process.env.PBA_PROJECT_ROOT?.trim() || process.cwd();
  const dataDir = process.env.PBA_DATA_DIR?.trim() || path.join(projectRoot, ".data");
  const registry = new WorkspaceRegistry({ dataDir, defaultWorkspaceId });
  const origin = process.env.PBA_MOCK_ORIGIN;
  if (origin && new URL(origin).hostname !== "127.0.0.1") throw new Error("Fixture origin must be local");
  const local = origin ? [new URL(origin).origin] : [];
  const real = process.env.PBA_EXECUTION_MODE === "pi";
  const external = real
    ? configuredOrigins(
        process.env.PBA_BROWSER_ORIGINS ??
          "https://www.bing.com,https://cn.bing.com,https://example.com,https://www.iana.org,https://developer.mozilla.org",
      )
    : [];
  const resources = real
    ? configuredOrigins(
        process.env.PBA_BROWSER_RESOURCE_ORIGINS ??
          "https://r.bing.com,https://th.bing.com,https://vcf.bing.com,https://browser.sentry-cdn.com",
      )
    : [];
  const token = process.env.PBA_WORKBENCH_TOKEN;
  if (!token) throw new Error("Missing workbench gateway token");
  // Opt-in only. The mock workbench does not navigate to external services.
  const chatgpt = process.env.PBA_WORKBENCH_CHATGPT_ENABLED === "true" ? ["https://chatgpt.com"] : [];
  const chatGrant = process.env.PBA_WORKBENCH_CHATGPT_CHAT_AUTHORIZED === "true" ? chatgpt : [];
  const pages = new WorkspacePages(
    process.env.PBA_WORKBENCH_PROFILES ?? `.data/workbench/${schema}/profiles`,
    [...local, ...external, ...chatgpt],
    [...local, ...chatGrant],
    local.map((url) => `${url}/chat`),
    chatgpt,
    [
      ...resources,
      ...(chatgpt.length
        ? [
            "https://cdn.oaistatic.com",
            "https://auth.openai.com",
            "https://cdn.auth0.com",
            "https://accounts.google.com",
            "https://www.gstatic.com",
            "https://ssl.gstatic.com",
            "https://lh3.googleusercontent.com",
            "https://challenges.cloudflare.com",
          ]
        : []),
    ],
    real ? "https://www.bing.com/" : undefined,
    real && process.env.PBA_BROWSER_PUBLIC_WEB !== "false" && process.env.PBA_BROWSER_ORIGINS === undefined,
  );
  await claimLocalOwner(pages.root, pages.ownerId);
  await pages.initialize(process.env.PBA_DESKTOP_BRIDGE_FILE);
  const server = gatewayServer(runtime, pages, token, boundary, { registry });
  await server.listen({ host: "127.0.0.1", port: Number(process.env.PBA_WORKBENCH_GATEWAY_PORT ?? 34101) });
  let closing = false;
  async function close() {
    if (closing) return;
    closing = true;
    await server.close();
    await pages.close();
    releaseOwner?.();
    await store.close();
  }
  process.once("SIGTERM", () => {
    void close();
  });
  process.once("SIGINT", () => {
    void close();
  });
}

function configuredOrigins(value: string): string[] {
  return value
    .split(",")
    .filter(Boolean)
    .map((entry) => {
      const url = new URL(entry.trim());
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
      )
        throw new Error("Invalid browser origin policy");
      return url.origin;
    });
}
