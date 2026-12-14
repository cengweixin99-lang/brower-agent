import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { workbenchServer } from "../apps/api/src/workbench/server.ts";
import {
  BudgetAdmissionError,
  type PriceSchedule,
  priceSchedule,
} from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";
import { costMicros } from "../packages/runtime/src/domain/cost.ts";

const quote: PriceSchedule = {
  provider: "local",
  model: "mock",
  version: "test-rates-v1",
  currency: "TEST",
  rates: { input: 1_000_000, output: 2_000_000, cacheRead: 250_000, cacheWrite: 3_000_000 },
};
test("integer price math separates cache tokens and rejects unsafe amounts", () => {
  assert.equal(costMicros({ input: 100, output: 100, cacheRead: 4, cacheWrite: 10 }, quote), 331);
  assert.equal(
    costMicros(
      { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
      { ...quote, rates: { ...quote.rates, input: 1 } },
    ),
    1,
  );
  assert.throws(() => costMicros({ input: -1, output: 0, cacheRead: 0, cacheWrite: 0 }, quote));
  assert.throws(() =>
    costMicros(
      { input: Number.MAX_SAFE_INTEGER, output: Number.MAX_SAFE_INTEGER, cacheRead: 0, cacheWrite: 0 },
      quote,
    ),
  );
});
test("durable cost reservations, late receipts, crash fencing and immutable run limits", async (t) => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_billing_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  const profile = await runtime.createProfile(meta(), "billing local");
  const conversation = await runtime.createConversation(meta(), profile, "cost test");
  const runId = await runtime.message(
    conversation,
    meta((await runtime.view(conversation)).conversation.version),
    "test",
  );
  const e = await runtime.start(runId);
  assert.ok(e);
  const request = { provider: "local", model: "mock", inputTokens: 100, outputTokens: 100 };
  const reserve = (id = randomUUID()) =>
    runtime.billing.reserve(id, runId, e.run.epoch, request, quote, 1000);
  const summary = async () => (await runtime.view(conversation)).costs[0];
  try {
    await runtime.billing.configure(runId, e.run.epoch, "TEST", 1000);
    assert.equal(await runtime.billing.remainingRequests(runId, e.run.epoch, 3), 3);
    assert.equal(await runtime.billing.inputAllowance(runId, e.run.epoch, quote, 100), 266);
    await t.test("parallel reservations serialize budget checks and reuse IDs once", async () => {
      const ids = [randomUUID(), randomUUID(), randomUUID()];
      const result = await Promise.allSettled(ids.map(reserve));
      assert.equal(result.filter((r) => r.status === "fulfilled").length, 2);
      assert.equal((await summary())?.reservedMicros, 1000);
      assert.equal(await runtime.billing.inputAllowance(runId, e.run.epoch, quote, 100), 0);
      const id = ids[result.findIndex((r) => r.status === "fulfilled")];
      assert.ok(id);
      await reserve(id);
      await runtime.billing.dispatch(id, runId, e.run.epoch);
      await assert.rejects(runtime.billing.dispatch(id, runId, e.run.epoch), /not_dispatchable/);
      await runtime.billing.settle(id, runId, { input: 100, output: 100, cacheRead: 0, cacheWrite: 0 }, null);
      await runtime.billing.settle(id, runId, { input: 100, output: 100, cacheRead: 0, cacheWrite: 0 }, null);
      assert.equal((await summary())?.settledMicros, 300);
      await assert.rejects(
        runtime.billing.settle(id, runId, { input: 200, output: 100, cacheRead: 0, cacheWrite: 0 }, null),
        /receipt_conflict/,
      );
      const calls = await runtime.tx((tx) => tx.list("modelCalls"));
      for (const c of calls) if (c.state === "reserved") await runtime.billing.cancel(c.id, runId);
    });
    await t.test("request count cap blocks dispatch independently of token or money capacity", async () => {
      await assert.rejects(
        runtime.billing.reserve(randomUUID(), runId, e.run.epoch, request, quote, 1000, 1),
        /model_budget_exhausted/,
      );
      assert.equal((await summary())?.requests, 1);
      assert.equal(await runtime.billing.remainingRequests(runId, e.run.epoch, 3), 2);
    });
    await t.test("stop leaves dispatched fees unknown and accepts a later receipt once", async () => {
      const id = await reserve();
      await runtime.billing.dispatch(id, runId, e.run.epoch);
      await runtime.stop(runId, meta((await runtime.view(conversation)).conversation.version));
      await runtime.reconcileControls(async () => {});
      assert.equal((await summary())?.unknownMicros, 500);
      assert.equal((await summary())?.availableMicros, 200);
      await runtime.billing.cancel(id, runId); // Dispatch cannot be refunded by cancellation.
      assert.equal((await summary())?.unknownMicros, 500);
      await runtime.billing.settle(id, runId, { input: 80, output: 10, cacheRead: 0, cacheWrite: 0 }, null);
      await runtime.billing.settle(id, runId, null, "late_timeout");
      assert.equal((await summary())?.settledMicros, 400);
      assert.equal((await summary())?.unknownMicros, 0);
      await store.initialize(); // Same schema and receipts survive restart.
      assert.equal((await summary())?.settledMicros, 400);
      await assert.rejects(reserve(), /execution_revoked/);
      await assert.rejects(runtime.billing.remainingRequests(runId, e.run.epoch, 3), /execution_revoked/);
    });
    await t.test("executor recovery cancels unsent reservations but holds dispatched requests", async () => {
      const id = await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "recover billing",
      );
      const first = await runtime.start(id);
      assert.ok(first);
      await runtime.billing.configure(id, first.run.epoch, "TEST", 2000);
      const sent = randomUUID(),
        unsent = randomUUID();
      for (const call of [sent, unsent])
        await runtime.billing.reserve(call, id, first.run.epoch, request, quote, 2000);
      await runtime.billing.dispatch(sent, id, first.run.epoch);
      const next = await runtime.recovery.retry(id, first.run.epoch, true, async () => {});
      assert.ok(next);
      let cost = (await runtime.view(conversation)).costs.at(-1);
      assert.equal(cost?.unknownMicros, 500);
      assert.equal(cost?.reservedMicros, 0);
      assert.equal(cost?.availableMicros, 1500);
      await assert.rejects(runtime.billing.dispatch(unsent, id, first.run.epoch), /execution_revoked/);
      const current = randomUUID();
      await runtime.billing.reserve(current, id, next.run.epoch, request, quote, 2000);
      const calls = await runtime.tx((tx) => tx.list("modelCalls"));
      assert.equal(calls.find((c) => c.id === sent)?.state, "unknown");
      assert.equal(calls.find((c) => c.id === unsent)?.state, "cancelled");
      await runtime.billing.settle(sent, id, { input: 100, output: 100, cacheRead: 0, cacheWrite: 0 }, null);
      cost = (await runtime.view(conversation)).costs.at(-1);
      assert.equal(cost?.settledMicros, 300);
      assert.equal(cost?.reservedMicros, 500);
      await runtime.stop(id, meta((await runtime.view(conversation)).conversation.version));
      await runtime.reconcileControls(async () => {});
    });
    await t.test("configured limit persists even when the first request cannot be afforded", async () => {
      const id = await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "new task",
      );
      const next = await runtime.start(id);
      assert.ok(next);
      await runtime.billing.configure(id, next.run.epoch, "TEST", 0);
      await assert.rejects(
        runtime.billing.reserve(randomUUID(), id, next.run.epoch, request, quote, 0),
        /model_budget_exhausted/,
      );
      assert.equal((await runtime.view(conversation)).costs.at(-1)?.limitMicros, 0);
      await assert.rejects(
        runtime.billing.configure(id, next.run.epoch, "TEST", 1000),
        /budget_policy_changed/,
      );
    });
    await t.test("v4 schema migration retains existing tasks and installs the cost ledger", async () => {
      await store.pool.query(
        "DROP TABLE modelCalls; DROP TABLE budgets; ALTER TABLE workbench_schema DROP CONSTRAINT workbench_schema_version_check; UPDATE workbench_schema SET version=4; ALTER TABLE workbench_schema ADD CHECK(version=4)",
      );
      await store.initialize();
      assert.equal((await runtime.view(conversation)).runs.length, 3);
      assert.equal((await runtime.view(conversation)).costs.length, 0);
      assert.equal((await store.pool.query("SELECT version FROM workbench_schema")).rows[0].version, 6);
    });
  } finally {
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
  }
});

test("unpriced budgets count tokens, cannot masquerade as a zero-cost rate", () => {
  const tokens = priceSchedule({
    ...quote,
    currency: "TOKENS",
    rates: { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 1000000 },
  });
  assert.equal(costMicros({ input: 10, output: 2, cacheRead: 3, cacheWrite: 1 }, tokens), 16);
  assert.throws(
    () => priceSchedule({ ...tokens, rates: { ...tokens.rates, input: 0 } }),
    /invalid_token_budget_rate/,
  );
});

test("admission refusals retain exact transactional estimates and independent limit/held evidence", async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_refusal_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  try {
    for (const mode of ["request", "token", "cost", "unknown", "reserved", "overrun", "combined"] as const) {
      const profile = await runtime.createProfile(meta(), "admission fixture");
      const conversation = await runtime.createConversation(meta(), profile, "local");
      const runId = await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "test",
      );
      const execution = await runtime.start(runId);
      assert.ok(execution);
      const epoch = execution.run.epoch;
      const pricing: PriceSchedule =
        mode === "cost"
          ? quote
          : {
              ...quote,
              currency: "TOKENS",
              rates: { input: 1000000, output: 1000000, cacheRead: 1000000, cacheWrite: 1000000 },
            };
      const limit = mode === "token" || mode === "combined" ? 100 : 1000;
      const cap = mode === "request" || mode === "combined" ? 0 : 5;
      await runtime.billing.configure(runId, epoch, pricing.currency, limit);
      if (["unknown", "reserved", "overrun"].includes(mode)) {
        const seed = await runtime.billing.reserve(
          randomUUID(),
          runId,
          epoch,
          { provider: "local", model: "mock", inputTokens: 200, outputTokens: 100 },
          pricing,
          limit,
        );
        if (mode !== "reserved") {
          await runtime.billing.dispatch(seed, runId, epoch);
          await runtime.billing.settle(
            seed,
            runId,
            mode === "overrun" ? { input: 1100, output: 0, cacheRead: 0, cacheWrite: 0 } : null,
            "fixture",
          );
        }
      }
      const before = (await runtime.view(conversation)).costs[0];
      assert.ok(before);
      const id = randomUUID();
      await assert.rejects(
        runtime.billing.reserve(
          id,
          runId,
          epoch,
          { provider: "local", model: "mock", inputTokens: 600, outputTokens: 200 },
          pricing,
          limit,
          cap,
        ),
        (cause: unknown) => {
          assert.ok(cause instanceof BudgetAdmissionError);
          const detail = cause.admission;
          assert.equal(
            detail.reason,
            mode === "overrun"
              ? "budget_overrun"
              : cap === 0
                ? "request_limit"
                : mode === "cost"
                  ? "cost_limit"
                  : "token_limit",
          );
          assert.equal(detail.estimatedInputTokens, 600);
          assert.equal(detail.estimatedOutputTokens, 200);
          assert.equal(detail.requiredMicros, mode === "cost" ? 2200 : 800);
          assert.equal(detail.availableMicros, before.availableMicros);
          assert.equal(detail.remainingRequests, Math.max(0, cap - before.requests));
          assert.equal(detail.unknownMicros, mode === "unknown" ? 300 : 0);
          assert.equal(detail.unknownRequests, mode === "unknown" ? 1 : 0);
          assert.equal(detail.reservedMicros, mode === "reserved" ? 300 : 0);
          assert.equal(detail.requestLimitReached, cap === 0);
          assert.equal(detail.reservationExceedsAvailable, mode !== "request");
          assert.equal(detail.overrun, mode === "overrun");
          return true;
        },
      );
      assert.equal(await runtime.tx((tx) => tx.get("modelCalls", id)), null);
      assert.deepEqual((await runtime.view(conversation)).costs[0], before, "refusal never consumes budget");
      await runtime.stop(runId, meta((await runtime.view(conversation)).conversation.version));
      await runtime.reconcileControls(async () => {});
    }
  } finally {
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
  }
});

test("explicit budget extension is idempotent, preserves unknown charges and resumes the same Run", async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_extend_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID),
    server = workbenchServer(runtime);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  try {
    const profile = await runtime.createProfile(meta(), "local");
    const conversation = await runtime.createConversation(meta(), profile, "extension");
    const version = async () => (await runtime.view(conversation)).conversation.version;
    const runId = await runtime.message(conversation, meta(await version()), "test");
    const first = await runtime.start(runId);
    assert.ok(first);
    await runtime.billing.configure(runId, first.run.epoch, "TEST", 1000);
    const request = { provider: "local", model: "mock", inputTokens: 100, outputTokens: 100 };
    const call = await runtime.billing.reserve(randomUUID(), runId, first.run.epoch, request, quote, 1000, 1);
    await runtime.billing.dispatch(call, runId, first.run.epoch);
    await assert.rejects(runtime.billing.extend(runId, meta(await version()), 1000, 2), /requires_pause/);
    await runtime.requestHandoff(runId, first.run.epoch, "budget");
    await runtime.reconcileControls(async () => {});
    const payload = { ...meta(await version()), additionalMicros: 1000, additionalRequests: 2 };
    const send = (body: typeof payload) =>
      server.inject({ method: "POST", url: `/runs/${runId}/budget`, payload: body });
    assert.equal((await send({ ...payload, expectedVersion: 0 })).statusCode, 409);
    assert.equal((await send(payload)).statusCode, 200);
    assert.equal((await send(payload)).statusCode, 200);
    assert.equal((await send({ ...payload, additionalMicros: 2000 })).statusCode, 409);
    await store.initialize();
    const view = await runtime.view(conversation);
    assert.equal(view.runs[0]?.status, "suspended");
    assert.equal(view.costs[0]?.limitMicros, 2000);
    assert.equal(view.costs[0]?.unknownMicros, 500);
    assert.equal(view.costs[0]?.requests, 1);
    await runtime.control(runId, meta(await version()), "resume");
    await runtime.reconcileControls(async () => {});
    const next = await runtime.start(runId);
    assert.ok(next);
    await runtime.billing.configure(runId, next.run.epoch, "TEST", 1000);
    assert.equal(await runtime.billing.remainingRequests(runId, next.run.epoch, 1), 2);
    for (let i = 0; i < 2; i++)
      await runtime.billing.reserve(randomUUID(), runId, next.run.epoch, request, quote, 1000, 1);
    await assert.rejects(
      runtime.billing.reserve(randomUUID(), runId, next.run.epoch, request, quote, 1000, 1),
      /model_budget_exhausted/,
    );
    assert.equal(await runtime.billing.remainingRequests(runId, next.run.epoch, 1), 0);
    assert.equal((await runtime.view(conversation)).runs.length, 1);
    assert.equal((await runtime.view(conversation)).costs[0]?.requests, 3);
  } finally {
    await server.close();
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
  }
});
