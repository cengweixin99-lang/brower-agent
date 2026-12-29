import type { BrowserControl, BrowserSession } from "@pba/contracts/workbench";
import { context, emit, errorFields, newContext, span } from "@pba/diagnostics";
import type { Runtime } from "@pba/runtime";
import type { WorkspacePages } from "./pages.ts";

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "stopped"]);
const BACKOFF_MS = [10_000, 30_000, 60_000, 300_000] as const;
const RECREATE_WINDOW_MS = 60_000;
const RECREATE_CIRCUIT_THRESHOLD = 3;
const RECREATE_BACKOFF_MS = [15_000, 30_000, 60_000, 300_000] as const;
const DEFAULT_RESTORE_TIMEOUT_MS = 25_000;

// Called in the gateway input lane, never concurrently with an action. Durable
// revocation happens before replacing page bindings or returning human control.
export class Reconnect {
  readonly runtime: Runtime;
  readonly pages: WorkspacePages;
  private readonly busySession: (sessionId: string) => boolean;
  private readonly runInLane: <T>(sessionId: string, work: () => Promise<T>) => Promise<T>;
  private readonly clock: () => number;
  private readonly restoreTimeoutMs: number;
  private readonly failedBackoff = new Map<string, { attempts: number; retryAfter: number }>();
  private readonly recreateHistory = new Map<string, number[]>();
  constructor(
    runtime: Runtime,
    pages: WorkspacePages,
    busySession: (sessionId: string) => boolean = () => false,
    runInLane: <T>(sessionId: string, work: () => Promise<T>) => Promise<T> = (_id, work) => work(),
    clock: () => number = Date.now,
    restoreTimeoutMs = DEFAULT_RESTORE_TIMEOUT_MS,
  ) {
    this.runtime = runtime;
    this.pages = pages;
    this.busySession = busySession;
    this.runInLane = runInLane;
    this.clock = clock;
    this.restoreTimeoutMs = restoreTimeoutMs;
  }
  private recentRecreates(sessionId: string, now: number): number[] {
    const cutoff = now - RECREATE_WINDOW_MS;
    const recent = (this.recreateHistory.get(sessionId) ?? []).filter((ts) => ts > cutoff);
    if (recent.length > 0) this.recreateHistory.set(sessionId, recent);
    else this.recreateHistory.delete(sessionId);
    return recent;
  }
  private recordRecreate(sessionId: string, now: number): { count: number; backoffMs: number | null } {
    const recent = this.recentRecreates(sessionId, now);
    recent.push(now);
    this.recreateHistory.set(sessionId, recent);
    if (recent.length < RECREATE_CIRCUIT_THRESHOLD) {
      return { count: recent.length, backoffMs: null };
    }
    const step = Math.min(recent.length - RECREATE_CIRCUIT_THRESHOLD, RECREATE_BACKOFF_MS.length - 1);
    const backoffMs = RECREATE_BACKOFF_MS[step] ?? 300_000;
    this.failedBackoff.set(sessionId, { attempts: recent.length, retryAfter: now + backoffMs });
    return { count: recent.length, backoffMs };
  }
  async sync(focusSessionId?: string) {
    const sessions = await this.runtime.recovery.sessions();
    try {
      await this.pages.connect();
    } catch (error) {
      emit("gateway", "session.connect", "error", errorFields(error), context() ?? newContext());
      for (const s of sessions) {
        this.pages.evict(s.id);
        await this.runtime.recovery.disconnect(s.id);
      }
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
    const now = this.clock();
    if (focusSessionId) this.failedBackoff.delete(focusSessionId);

    // Evict any dead/closed page handles upfront so stale entries never keep
    // sessions at elevated priority or mask disconnections.
    for (const s of sessions) {
      const existing = this.pages.pages.get(s.id);
      if (existing?.page.isClosed()) this.pages.evict(s.id);
    }

    const hasLiveHandle = (sessionId: string): boolean => {
      const workspace = this.pages.pages.get(sessionId);
      return Boolean(workspace && !workspace.page.isClosed());
    };

    const priority = (s: BrowserSession): number => {
      if (s.id === focusSessionId) return 0;
      if (activeSessions.has(s.id)) return 1;
      if (hasLiveHandle(s.id)) return 2;
      return 3;
    };

    const targets = focusSessionId
      ? sessions.filter((s) => s.id === focusSessionId)
      : sessions
          .filter((s) => {
            const backoff = this.failedBackoff.get(s.id);
            if (backoff && now < backoff.retryAfter) return false;
            if (activeSessions.has(s.id) || hasLiveHandle(s.id)) return true;
            if (archivedSessions.has(s.id)) return false;
            return true;
          })
          .toSorted((a, b) => priority(a) - priority(b));

    let coldRestored = 0;
    for (const candidate of targets) {
      if (!focusSessionId && this.busySession(candidate.id)) continue;
      if (!focusSessionId && priority(candidate) === 3 && coldRestored >= 1) break;
      const syncOne = async () => {
        const saved = focusSessionId
          ? candidate
          : ((await this.runtime.tx((tx) => tx.get("sessions", candidate.id))) ?? candidate);
        try {
          if (
            saved.state === "open" &&
            saved.instanceId === this.pages.instances.get(saved.id) &&
            (await this.pages.healthy(saved.id))
          ) {
            this.failedBackoff.delete(saved.id);
            this.recentRecreates(saved.id, this.clock());
            const page = this.pages.pages.get(saved.id)?.page;
            if (page && saved.instanceId)
              await this.runtime.recovery.page(saved.id, saved.instanceId, page.url(), await page.title());
            return;
          }
          const priorRecreates = this.recentRecreates(saved.id, this.clock());
          const circuitAlreadyOpen = priorRecreates.length >= RECREATE_CIRCUIT_THRESHOLD;
          if (priority(saved) === 3) coldRestored++;
          let session = saved;
          let lease = await this.runtime.tx((tx) => tx.get("leases", session.id));
          if (!lease) throw new Error("missing_lease");
          if (session.instanceId !== null || session.state === "lost") {
            this.pages.evict(session.id);
            const revoked = await this.runtime.recovery.disconnect(session.id);
            session = revoked.session;
            lease = revoked.lease;
            await this.pages.controlSession(session, lease.epoch, "quarantined");
          }
          const restored = await span("gateway", "session.restore", { sessionId: session.id }, () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            return Promise.race([
              this.pages.restore(session, circuitAlreadyOpen ? { skipNavigate: true } : undefined),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error("session_restore_timeout")), this.restoreTimeoutMs);
              }),
            ]).finally(() => {
              if (timer !== undefined) clearTimeout(timer);
            });
          });
          if (restored.outcome === "recreated") {
            const { count, backoffMs } = this.recordRecreate(session.id, this.clock());
            if (backoffMs !== null) {
              emit(
                "gateway",
                "session.reconnect.backoff",
                "error",
                {
                  attributes: {
                    reason: "session_lost",
                    outcome: "recreated",
                    count,
                    waitMs: backoffMs,
                    warning: true,
                  },
                },
                { ...(context() ?? newContext()), sessionId: session.id },
              );
            } else {
              this.failedBackoff.delete(session.id);
            }
          } else {
            this.failedBackoff.delete(session.id);
          }
          const restoredTitle = await restored.page.page.title().catch(() => "");
          if (
            !(await this.runtime.recovery.connected(
              session.id,
              lease.epoch,
              restored.instanceId,
              restored.page.page.url(),
              restoredTitle,
            ))
          )
            return;
          const current = await this.runtime.tx(async (tx) => ({
            lease: await tx.get("leases", session.id),
            active: (await tx.list("runs")).find(
              (r) => r.sessionId === session.id && r.status === "suspended",
            ),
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
          this.pages.evict(saved.id);
          const attempts = (this.failedBackoff.get(saved.id)?.attempts ?? 0) + 1;
          const waitMs = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)] ?? 60_000;
          this.failedBackoff.set(saved.id, { attempts, retryAfter: this.clock() + waitMs });
          emit("gateway", "session.reconnect", "error", errorFields(error), {
            ...(context() ?? newContext()),
            sessionId: saved.id,
          });
          // Restoration is retried with the same Profile and saved address. No
          // command is replayed and no Run is declared successful from reconnection.
          await this.runtime.recovery.disconnect(saved.id);
        }
      };
      if (focusSessionId) await syncOne();
      else await this.runInLane(candidate.id, syncOne);
    }
    await this.pages.persist();
  }
}
