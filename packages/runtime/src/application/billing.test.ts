import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { priceSchedule, type Records, RuntimeError, validateRecord } from "@pba/contracts/workbench";
import { costMicros } from "../domain/cost.ts";
import type { RuntimeStore, Transaction } from "../ports/store.ts";
import { Runtime } from "./runtime.ts";

class MemoryRuntimeStore implements RuntimeStore {
  private readonly workspaces = new Map<string, Map<keyof Records, Map<string, Records[keyof Records]>>>();

  private tableMap(workspaceId: string, table: keyof Records): Map<string, Records[keyof Records]> {
    let ws = this.workspaces.get(workspaceId);
    if (!ws) {
      ws = new Map();
      this.workspaces.set(workspaceId, ws);
    }
    let tbl = ws.get(table);
    if (!tbl) {
      tbl = new Map();
      ws.set(table, tbl);
    }
    return tbl;
  }

  async transaction<T>(workspaceId: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
    const self = this;
    const tx: Transaction = {
      async get<K extends keyof Records>(table: K, id: string): Promise<Records[K] | null> {
        const value = self.tableMap(workspaceId, table).get(id);
        return value ? (structuredClone(value) as Records[K]) : null;
      },
      async list<K extends keyof Records>(table: K): Promise<Records[K][]> {
        return [...self.tableMap(workspaceId, table).values()].map((v) => structuredClone(v) as Records[K]);
      },
      async put<K extends keyof Records>(table: K, value: Records[K]): Promise<void> {
        validateRecord(table, value);
        if (value.workspaceId !== workspaceId) throw new RuntimeError("workspace_mismatch", 403);
        self.tableMap(workspaceId, table).set(value.id, structuredClone(value));
      },
      async delete<K extends keyof Records>(table: K, id: string): Promise<boolean> {
        return self.tableMap(workspaceId, table).delete(id);
      },
    };
    return work(tx);
  }
}

test("Billing.extend accepts large TOKENS increments and CostSummary exposes additionalRequests", async () => {
  const store = new MemoryRuntimeStore();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });

  const profileId = await runtime.createProfile(meta(), "默认身份");
  const convId = await runtime.createConversation(meta(), profileId, "Token 预算测试");
  const version = async () => (await runtime.view(convId)).conversation.version;
  const runId = await runtime.message(convId, meta(await version()), "测试任务");
  const started = await runtime.start(runId);
  assert.ok(started);

  await runtime.billing.configure(runId, started.run.epoch, "TOKENS", 200_000);
  const initialCost = (await runtime.view(convId)).costs[0];
  assert.ok(initialCost);
  assert.equal(initialCost.currency, "TOKENS");
  assert.equal(initialCost.limitMicros, 200_000);
  assert.equal(initialCost.availableMicros, 200_000);
  assert.equal(initialCost.additionalRequests, 0);

  await runtime.pauseExecution(runId, started.run.epoch, "Token 额度不足", "budget");
  await runtime.reconcileControls(async () => {});

  // Extend by +500K tokens and +20 requests
  await runtime.billing.extend(runId, meta(await version()), 500_000, 20);
  const extendedCost = (await runtime.view(convId)).costs[0];
  assert.ok(extendedCost);
  assert.equal(extendedCost.limitMicros, 700_000);
  assert.equal(extendedCost.availableMicros, 700_000);
  assert.equal(extendedCost.additionalRequests, 20);

  // Resume and verify remainingRequests reflects the added +20 requests
  await runtime.control(runId, meta(await version()), "resume");
  await runtime.reconcileControls(async () => {});
  const resumed = await runtime.start(runId);
  assert.ok(resumed);
  assert.equal(await runtime.billing.remainingRequests(runId, resumed.run.epoch, 24), 44);
});

test("TOKENS priceSchedule supports 0.1x cacheRead weighting while rejecting zero-cost spoofing", () => {
  const schedule = priceSchedule({
    provider: "openai-compatible",
    model: "test-model",
    version: "unpriced-token-budget-v2",
    currency: "TOKENS",
    rates: { input: 1_000_000, output: 1_000_000, cacheRead: 100_000, cacheWrite: 1_000_000 },
  });
  // 1000 input + 200 output + 10_000 cacheRead * 0.1 (1000) + 0 cacheWrite = 2200
  assert.equal(costMicros({ input: 1000, output: 200, cacheRead: 10_000, cacheWrite: 0 }, schedule), 2200);
  assert.throws(
    () => priceSchedule({ ...schedule, rates: { ...schedule.rates, cacheRead: 0 } }),
    /invalid_token_budget_rate/,
  );
  assert.throws(
    () => priceSchedule({ ...schedule, rates: { ...schedule.rates, input: 0 } }),
    /invalid_token_budget_rate/,
  );
});
