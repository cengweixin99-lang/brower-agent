import { type BrowserControl, type Execution, RuntimeError, readOnlyAction } from "@pba/contracts/workbench";
import { unresolved } from "../domain/actions.ts";
import { revoke } from "../domain/control.ts";
import { assertExecution, terminal, transition } from "../domain/state.ts";
import { required } from "./records.ts";
import type { Runtime } from "./runtime.ts";
import { restoreReceipts } from "./tool-receipts.ts";

export class Recovery {
  readonly runtime: Runtime;
  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  // Persist the decision before returning to the workflow timer. Duplicate
  // callbacks/restarted workers cannot reset the limits or schedule twice.
  modelFailure(
    runId: string,
    epoch: number,
    callId: string,
    retryable: boolean,
    notice: string,
    retryAfterMs = 0,
    maxRequests = 64,
  ) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      const call = await required(tx, "modelCalls", callId);
      if (call.runId !== runId || call.state !== "unknown")
        throw new RuntimeError("model_retry_without_receipt");
      const previous = e.run.modelRecovery;
      if (previous?.callId === callId) return previous.retryAt;
      const cost = await this.runtime.billing.summary(tx, runId);
      const budget = await required(tx, "budgets", runId);
      const allowed =
        retryable &&
        retryAfterMs <= 60000 &&
        (previous?.consecutive ?? 0) < 2 &&
        (previous?.total ?? 0) < 6 &&
        cost !== null &&
        cost.availableMicros >= Math.min(call.reservedMicros, 16384) &&
        cost.requests < maxRequests + (budget.additionalRequests ?? 0);
      const consecutive = (previous?.consecutive ?? 0) + (allowed ? 1 : 0);
      const retryAt = allowed
        ? Date.now() +
          Math.max(retryAfterMs, (consecutive === 1 ? 2000 : 8000) + Math.floor(Math.random() * 500))
        : null;
      e.run.modelRecovery = {
        callId,
        consecutive,
        total: (previous?.total ?? 0) + (allowed ? 1 : 0),
        retryAt,
      };
      e.run.restoreCheckpoint = true;
      const conversation = await required(tx, "conversations", e.run.conversationId);
      if (!allowed) {
        revoke(e, "pause");
        e.run.reason = "model_error";
        await tx.put("leases", e.lease);
        await tx.put("messages", {
          ...this.runtime.entity(),
          conversationId: conversation.id,
          runId,
          sequence: conversation.nextMessage++,
          role: "assistant",
          text: notice,
        });
      }
      await tx.put("runs", e.run);
      await this.runtime.event(tx, conversation, allowed ? "model_retry_scheduled" : "model_retry_stopped");
      return retryAt;
    });
  }

  modelSucceeded(runId: string, epoch: number) {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      assertExecution(e.run, e.lease, epoch);
      if (!e.run.modelRecovery || (!e.run.modelRecovery.consecutive && e.run.modelRecovery.retryAt === null))
        return;
      e.run.modelRecovery.consecutive = 0;
      e.run.modelRecovery.retryAt = null;
      await tx.put("runs", e.run);
      await this.runtime.event(
        tx,
        await required(tx, "conversations", e.run.conversationId),
        "model_recovered",
      );
    });
  }

  // The gateway calls this only after draining its action lane. A Temporal retry
  // alone is not evidence that the previous browser operation has stopped.
  retry(
    runId: string,
    expectedEpoch: number,
    pageAvailable: boolean,
    apply: (e: Execution, mode: BrowserControl) => Promise<void>,
  ): Promise<Execution | null> {
    return this.runtime.tx(async (tx) => {
      const e = await this.runtime.execution(tx, runId);
      if (e.run.status !== "running" || e.run.epoch !== expectedEpoch) return null;
      assertExecution(e.run, e.lease, expectedEpoch);
      // Fencing and native acknowledgement precede granting the replacement.
      e.lease.epoch++;
      await apply(e, "paused");
      const actions = (await tx.list("actions")).filter((a) => a.runId === runId);
      for (const a of actions) {
        if (a.phase !== "dispatching") continue;
        a.phase = "settled";
        if (readOnlyAction(a.request)) {
          a.outcome = "failed_with_effect";
          a.result =
            '{"kind":"read_unavailable","recoverable":true,"next":"Previous read was interrupted. Reissue the read with a new action or choose another source."}';
          a.replyPending = true;
          await tx.put("actions", a);
          continue;
        }
        a.outcome = "unknown";
        a.result = "executor_receipt_missing";
        a.replyPending = true;
        await tx.put("actions", a);
        await tx.put("reconciliations", {
          ...this.runtime.entity(),
          actionId: a.id,
          conclusion: "unknown",
          evidence: ["Gateway input lane drained; durable dispatch exists without a receipt."],
          actorId: null,
          source: "system",
        });
      }
      const records = await tx.list("reconciliations");
      const unknown = actions.some((a) => unresolved(a, records));
      e.run.epoch = e.lease.epoch;
      if (unknown || !pageAvailable) {
        transition(e.run, "suspended");
        e.run.reason = unknown ? "uncertain_action" : "session_lost";
        e.run.error = unknown ? "executor_receipt_missing" : "browser_reconnection_required";
        e.lease.state = "quarantined";
        await apply(e, "quarantined");
      } else {
        e.lease.state = "agent";
        await apply(e, "agent");
      }
      await tx.put("runs", e.run);
      await tx.put("leases", e.lease);
      await this.runtime.event(
        tx,
        await required(tx, "conversations", e.run.conversationId),
        e.run.status === "running" ? "execution_recovered" : "recovery_requires_review",
      );
      return e.run.status === "running" ? e : null;
    });
  }

  checkpoint(runId: string) {
    return this.runtime.tx(async (tx) =>
      restoreReceipts(tx, runId, (await tx.get("checkpoints", runId))?.messages ?? []),
    );
  }

  sessions() {
    return this.runtime.tx((tx) => tx.list("sessions"));
  }

  // Revoke before reconnecting. Only an isolated gateway may call this; browser
  // loss and transport loss both invalidate in-memory target references.
  disconnect(sessionId: string) {
    return this.runtime.tx(async (tx) => {
      const s = await required(tx, "sessions", sessionId);
      const lease = await required(tx, "leases", sessionId);
      if (s.state === "lost") return { session: s, lease };
      s.state = "lost";
      s.recovery = "reconnecting";
      s.notice = "浏览器连接中断，正在重新连接。执行已暂停，聊天记录和 Profile 已保留。";
      lease.epoch++;
      lease.state = "quarantined";
      const runs = (await tx.list("runs")).filter((r) => r.sessionId === sessionId);
      for (const run of runs) {
        await this.runtime.permissions.invalidate(tx, run.id);
        if (terminal(run.status)) continue;
        // A queued Run has not started; it becomes a waiting Run, not a failure.
        run.status = run.control === "stop" ? "stopped" : "suspended";
        run.reason = "session_lost";
        run.control = null;
        run.restoreCheckpoint = true;
        run.error = "browser_reconnecting";
        await tx.put("runs", run);
      }
      for (const a of await tx.list("actions")) {
        if (a.sessionId !== sessionId) continue;
        if (a.phase === "dispatching") {
          a.phase = "settled";
          if (readOnlyAction(a.request)) {
            a.outcome = "failed_with_effect";
            a.result =
              '{"kind":"read_unavailable","recoverable":true,"next":"Browser disconnected during a read. Read again after reconnection."}';
            a.replyPending = true;
            await tx.put("actions", a);
            continue;
          }
          a.outcome = "unknown";
          a.result = "gateway_receipt_missing";
          a.replyPending = true;
          await tx.put("actions", a);
          await tx.put("reconciliations", {
            ...this.runtime.entity(),
            actionId: a.id,
            conclusion: "unknown",
            evidence: ["Execution connection lost after durable dispatch; effect must be verified."],
            actorId: null,
            source: "system",
          });
        } else if (a.phase === "prepared") {
          a.phase = "cancelled";
          a.outcome = "failed_no_effect";
          a.result = "browser_reference_lost";
          await tx.put("actions", a);
        }
      }
      await tx.put("sessions", s);
      await tx.put("leases", lease);
      const c = (await tx.list("conversations")).find((c) => c.sessionId === sessionId);
      if (c) await this.runtime.event(tx, c, "browser_disconnected");
      return { session: s, lease };
    });
  }

  connected(sessionId: string, epoch: number, instanceId: string, url: string, title: string) {
    return this.runtime.tx(async (tx) => {
      const s = await required(tx, "sessions", sessionId);
      const lease = await required(tx, "leases", sessionId);
      if (lease.epoch !== epoch) return false; // Stop/new instructions raced with reconnection.
      const recovering = s.state === "lost";
      const retained = s.instanceId === instanceId;
      s.instanceId = instanceId;
      s.url = url;
      s.title = title;
      s.state = "open";
      if (recovering) {
        s.recovery = retained ? "retained" : "recreated";
        s.notice = retained
          ? "浏览器已重新连接，原页面仍在。执行保持暂停；核对页面后可继续。"
          : "浏览器已重新创建，并复用原 Profile。仅恢复最近保存的地址；未保存的输入、滚动位置和页面内存状态已丢失。请检查登录状态及页面后再继续。";
        const actions = (await tx.list("actions")).filter((a) => a.sessionId === sessionId);
        const records = await tx.list("reconciliations");
        const unknown = actions.find((a) => unresolved(a, records));
        const runs = (await tx.list("runs")).filter((r) => r.sessionId === sessionId);
        lease.state = unknown ? "quarantined" : "idle";
        lease.runId = unknown?.runId ?? null;
        for (const run of runs) {
          if (terminal(run.status)) continue;
          run.status = "suspended";
          run.reason = unknown ? "uncertain_action" : "paused";
          run.error = null;
          if (unknown) lease.runId = run.id;
          await tx.put("runs", run);
        }
        await tx.put("leases", lease);
      }
      await tx.put("sessions", s);
      const c = (await tx.list("conversations")).find((c) => c.sessionId === sessionId);
      if (c) await this.runtime.event(tx, c, recovering ? "browser_reconnected" : "browser_attached");
      return true;
    });
  }

  page(sessionId: string, instanceId: string, url: string, title: string) {
    return this.runtime.tx(async (tx) => {
      const s = await required(tx, "sessions", sessionId);
      if (s.state !== "open" || s.instanceId !== instanceId || (s.url === url && s.title === title)) return;
      s.url = url;
      s.title = title;
      await tx.put("sessions", s);
    });
  }

  activateTab(sessionId: string, epoch: number, instanceId: string, url: string, title: string) {
    return this.runtime.tx(async (tx) => {
      const s = await required(tx, "sessions", sessionId);
      const lease = await required(tx, "leases", sessionId);
      if (lease.epoch !== epoch || s.state !== "open") return false;
      s.instanceId = instanceId;
      s.url = url;
      s.title = title;
      await tx.put("sessions", s);
      return true;
    });
  }
}
