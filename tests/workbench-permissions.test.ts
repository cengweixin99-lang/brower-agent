import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { ActionBinding } from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";

const meta = (version = 0) => ({ commandId: randomUUID(), expectedVersion: version });
const apply = async () => {};
test("R3 authority: binding, ownership, stop races, expiry and denial cannot be bypassed", async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_permissions_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  try {
    const profile = await runtime.createProfile(meta(), "fixture");
    async function pending() {
      const c = await runtime.createConversation(meta(), profile, "authority");
      const id = await runtime.message(c, meta((await runtime.view(c)).conversation.version), "publish");
      const e = await runtime.start(id);
      assert.ok(e);
      const a = await runtime.prepareAction(id, e.run.epoch, "original-call", {
        type: "navigate",
        url: "http://127.0.0.1/fixture",
      });
      assert.equal(
        (
          await runtime.prepareAction(id, e.run.epoch, "original-call", {
            url: "http://127.0.0.1/fixture",
            type: "navigate",
          })
        ).id,
        a.id,
        "JSONB field order must not break tool idempotency",
      );
      const binding: ActionBinding = {
        url: "http://127.0.0.1/fixture",
        profileId: profile,
        documentId: randomUUID(),
        fingerprint: "digest",
        label: "publish",
        preview: "original content",
      };
      await runtime.permissions.admit(
        a.id,
        binding,
        { level: "L2", decision: "confirm", reason: "publish" },
        apply,
      );
      const p = (await runtime.view(c)).approvals[0];
      assert.ok(p);
      return { c, id, a, binding, p };
    }
    async function stop(c: string, id: string) {
      await runtime.stop(id, meta((await runtime.view(c)).conversation.version));
      await runtime.reconcileControls(apply);
    }
    for (const key of ["url", "profileId", "documentId", "fingerprint", "label", "preview"] as const) {
      const { c, id, a, p, binding } = await pending();
      await runtime.permissions.decide(
        p.id,
        meta((await runtime.view(c)).conversation.version),
        p.digest,
        "approved",
      );
      const e = await runtime.start(id);
      assert.ok(e);
      await runtime.permissions.resume(a.id, id, e.run.epoch);
      assert.equal(await runtime.permissions.validate(a.id, { ...binding, [key]: "changed" }), false, key);
      assert.equal((await runtime.view(c)).approvals[0]?.status, "invalidated");
      await stop(c, id);
    }
    const x = await pending();
    const foreign = new Runtime(store, randomUUID(), randomUUID);
    await assert.rejects(
      foreign.permissions.decide(x.p.id, meta(), x.p.digest, "approved"),
      /approvals_not_found/,
    );
    await assert.rejects(
      runtime.permissions.decide(
        x.p.id,
        meta((await runtime.view(x.c)).conversation.version),
        "other",
        "approved",
      ),
      /approval_binding_mismatch/,
    );
    const approve = meta((await runtime.view(x.c)).conversation.version);
    await runtime.permissions.decide(x.p.id, approve, x.p.digest, "approved");
    await stop(x.c, x.id);
    assert.equal(
      await runtime.permissions.decide(x.p.id, approve, x.p.digest, "approved"),
      x.a.id,
      "replayed command only returns its original acknowledgement",
    );
    assert.equal((await runtime.getExecution(x.id)).run.status, "stopped");
    assert.equal((await runtime.view(x.c)).actions[0]?.phase, "cancelled");
    const expired = await pending();
    await runtime.permissions.decide(
      expired.p.id,
      meta((await runtime.view(expired.c)).conversation.version),
      expired.p.digest,
      "approved",
    );
    await runtime.tx(async (tx) => {
      const p = await tx.get("approvals", expired.p.id);
      assert.ok(p);
      p.expiresAt = new Date(0).toISOString();
      await tx.put("approvals", p);
    });
    const e = await runtime.start(expired.id);
    assert.ok(e);
    await runtime.permissions.resume(expired.a.id, expired.id, e.run.epoch);
    await assert.rejects(runtime.dispatch(expired.a.id), /authorization_expired_or_invalid/);
    assert.equal(
      await runtime.permissions.validate(expired.a.id, expired.binding),
      false,
      "expiry checked again at dispatch",
    );
    await stop(expired.c, expired.id);
    const denied = await pending();
    await runtime.permissions.decide(
      denied.p.id,
      meta((await runtime.view(denied.c)).conversation.version),
      denied.p.digest,
      "denied",
    );
    const d = await runtime.start(denied.id);
    assert.ok(d);
    const repeated = await runtime.prepareAction(d.run.id, d.run.epoch, "different-call", {
      type: "navigate",
      url: "http://127.0.0.1/fixture",
    });
    const blocked = await runtime.permissions.admit(
      repeated.id,
      denied.binding,
      { level: "L2", decision: "confirm", reason: "same operation" },
      apply,
    );
    assert.equal(blocked.phase, "cancelled");
    assert.equal(blocked.result, "authorization_denied");
    assert.equal((await runtime.view(denied.c)).approvals.length, 1);
    await stop(denied.c, denied.id);
    assert.equal(await runtime.reconciliationPending(), false);

    const c = await runtime.createConversation(meta(), profile, "unknown effect notice");
    const id = await runtime.message(c, meta((await runtime.view(c)).conversation.version), "navigate");
    const active = await runtime.start(id);
    assert.ok(active);
    const action = await runtime.prepareAction(id, active.run.epoch, "unknown-call", {
      type: "navigate",
      url: "http://127.0.0.1/fixture",
    });
    await runtime.permissions.admit(
      action.id,
      x.binding,
      { level: "L0", decision: "allow", reason: "read" },
      apply,
    );
    await runtime.dispatch(action.id);
    await runtime.settle(action.id, "unknown", "unconfirmed");
    await assert.rejects(
      runtime.permissions.unknown(action.id, async () => {
        throw new Error("control failed");
      }),
    );
    assert.equal((await runtime.view(c)).messages.filter((m) => m.role === "assistant").length, 0);
    await runtime.permissions.unknown(action.id, apply);
    await runtime.permissions.unknown(action.id, apply);
    const suspended = await runtime.view(c);
    assert.equal(suspended.runs[0]?.status, "suspended");
    assert.equal(suspended.lease.state, "quarantined");
    const notices = suspended.messages.filter((m) => m.role === "assistant");
    assert.equal(notices.length, 1, "repeat acknowledgement must not duplicate the explanation");
    assert.match(notices[0]?.text ?? "", /不会自动重试/);
    assert.equal(
      await runtime.reconciliationPending(),
      false,
      "unresolved quarantine is not idle reconciliation work",
    );
    await runtime.permissions.resolve(
      action.id,
      meta(suspended.conversation.version),
      "not_occurred",
      "checked locally",
    );
    assert.equal(await runtime.reconciliationPending(), true);
    await runtime.permissions.reconcile(apply);
    assert.equal(await runtime.reconciliationPending(), false);
    await runtime.stop(id, meta((await runtime.view(c)).conversation.version));
    assert.equal(await runtime.reconciliationPending(), true);
    await runtime.reconcileControls(apply);
    assert.equal((await runtime.getExecution(id)).run.status, "stopped");
    assert.equal(await runtime.reconciliationPending(), false);
  } finally {
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
  }
});
