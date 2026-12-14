import type { BrowserControl, BrowserSession } from "@pba/contracts/workbench";
import { context, emit, errorFields, newContext, span } from "@pba/diagnostics";
import type { Runtime } from "@pba/runtime";
import type { WorkspacePages } from "./pages.ts";

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "stopped"]);
const BACKOFF_MS = [10_000, 30_000, 60_000, 300_000] as const;

// Called in the gateway input lane, never concurrently with an action. Durable
// revocation happens before replacing page bindings or returning human control.
export class Reconnect {
  readonly runtime: Runtime;
  readonly pages: WorkspacePages;
  private readonly failedBackoff = new Map<string, { attempts: number; retryAfter: number }>();
  constructor(runtime: Runtime, pages: WorkspacePages) {
    this.runtime = runtime;
    this.pages = pages;
  }
  async sync(focusSessionId?: string) {
    const sessions = await this.runtime.recovery.sessions();
    try {
      await this.pages.connect();
    } catch (error) {
      emit("gateway", "session.connect", "error", errorFields(error), context() ?? newContext());
      for (const s of sessions) await this.runtime.recovery.disconnect(s.id);
      throw new Error("browser_connection_unavailable");
    }
    if (sessions.length === 0) {
      await this.pages.persist();
      return;
    }
    const meta = await this.runtime.tx(async (tx) => ({
      conversations: await tx.list("conversations"),
      runs: await tx.list("runs"),
    }));

    const activeSessions = new Set(
      meta.runs.filter((r) => !TERMINAL_RUN_STATUSES.has(r.status)).map((r) => r.sessionId),
    );
    const archivedSessions = new Set(
      meta.conversations.filter((c) => c.archived === true).map((c) => c.sessionId),
    );
    const now = Date.now();
    if (focusSessionId) this.failedBackoff.delete(focusSessionId);

    const priority = (s: BrowserSession): number => {
      if (s.id === focusSessionId) return 0;
      if (activeSessions.has(s.id)) return 1;
      if (this.pages.pages.has(s.id)) return 2;
      return 3;
    };

    const targets = focusSessionId
      ? sessions.filter((s) => s.id === focusSessionId)
      : sessions
          .filter((s) => {
            if (activeSessions.has(s.id) || this.pages.pages.has(s.id)) return true;
            if (archivedSessions.has(s.id)) return false;
            const backoff = this.failedBackoff.get(s.id);
            return !backoff || now >= backoff.retryAfter;
          })
          .toSorted((a, b) => priority(a) - priority(b));

    let coldRestored = 0;
    for (const saved of targets) {
      if (!focusSessionId && priority(saved) === 3 && coldRestored >= 1) break;
      try {
        if (
          saved.state === "open" &&
          saved.instanceId === this.pages.instances.get(saved.id) &&
          (await this.pages.healthy(saved.id))
        ) {
          this.failedBackoff.delete(saved.id);
          const page = this.pages.pages.get(saved.id)?.page;
          if (page && saved.instanceId)
            await this.runtime.recovery.page(saved.id, saved.instanceId, page.url(), await page.title());
          continue;
        }
        if (priority(saved) === 3) coldRestored++;
        let session = saved;
        let lease = await this.runtime.tx((tx) => tx.get("leases", session.id));
        if (!lease) throw new Error("missing_lease");
        if (session.instanceId !== null || session.state === "lost") {
          const revoked = await this.runtime.recovery.disconnect(session.id);
          session = revoked.session;
          lease = revoked.lease;
          await this.pages.controlSession(session, lease.epoch, "quarantined");
        }
        const restored = await span("gateway", "session.restore", { sessionId: session.id }, () =>
          this.pages.restore(session),
        );
        this.failedBackoff.delete(session.id);
        if (
          !(await this.runtime.recovery.connected(
            session.id,
            lease.epoch,
            restored.instanceId,
            restored.page.page.url(),
            await restored.page.page.title(),
          ))
        )
          continue;
        const current = await this.runtime.tx(async (tx) => ({
          lease: await tx.get("leases", session.id),
          active: (await tx.list("runs")).find((r) => r.sessionId === session.id && r.status === "suspended"),
        }));
        if (current.lease) {
          const mode: BrowserControl =
            current.lease.state === "quarantined"
              ? "quarantined"
              : current.lease.state === "human"
                ? "human"
                : current.lease.state === "agent"
                  ? "agent"
                  : current.active
                    ? "paused"
                    : "idle";
          await this.pages.controlSession(session, current.lease.epoch, mode);
        }
      } catch (error) {
        const attempts = (this.failedBackoff.get(saved.id)?.attempts ?? 0) + 1;
        const waitMs = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)] ?? 60_000;
        this.failedBackoff.set(saved.id, { attempts, retryAfter: Date.now() + waitMs });
        emit("gateway", "session.reconnect", "error", errorFields(error), {
          ...(context() ?? newContext()),
          sessionId: saved.id,
        });
        // Restoration is retried with the same Profile and saved address. No
        // command is replayed and no Run is declared successful from reconnection.
        await this.runtime.recovery.disconnect(saved.id);
      }
    }
    await this.pages.persist();
  }
}
