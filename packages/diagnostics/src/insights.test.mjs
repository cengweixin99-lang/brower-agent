import assert from "node:assert/strict";
import { test } from "node:test";
import { traceIntegrity } from "./insights.mjs";
import { createReport } from "./report.mjs";

function fixture() {
  const builder = createReport();
  let sequence = 0;
  const event = (fields) => ({
    version: 1,
    time: "2026-01-01T00:00:00.000Z",
    service: "fixture",
    processInstanceId: "p",
    traceId: "trace",
    spanId: "root",
    runId: "run",
    event: "work",
    status: "info",
    sequence: ++sequence,
    ...fields,
  });
  const add = (fields) => {
    const e = event(fields);
    builder.add(e);
    return e;
  };
  return { builder, add };
}
test("quality separates runs, deduplicates spans and receipts, and uses progress snapshots rather than sums", () => {
  const { builder, add } = fixture();
  const first = add({ event: "model.provider", spanId: "provider", status: "started" });
  builder.add(first);
  add({ event: "model.provider", spanId: "provider", status: "ok", durationMs: 8 });
  add({ event: "model.provider", spanId: "other", runId: "other-run", status: "started" });
  add({ event: "action.receipt", actionId: "action", attributes: { outcome: "unknown" } });
  add({ event: "action.receipt", actionId: "action", attributes: { outcome: "succeeded" } });
  add({ event: "action.receipt", actionId: "action", attributes: { outcome: "succeeded" } });
  add({ event: "progress.evidence", attributes: { verified: 2, unchanged: 5, warning: true } });
  add({ event: "progress.evidence", attributes: { verified: 3, unchanged: 0, warning: false } });
  add({ event: "context.prepared", attributes: { truncated: true } });
  add({ event: "run.result", attributes: { outcome: "completed" } });
  const report = builder.finish();
  const run = report.quality.find((r) => r.runId === "run");
  assert.equal(run.providerAttempts, 1);
  assert.equal(run.actionsWithReceipts, 1);
  assert.equal(run.receiptEvents, 3);
  assert.deepEqual(run.actionOutcomes, { succeeded: 1 });
  assert.equal(run.progress.verifiedTurnsLatest, 3);
  assert.equal(run.progress.maxUnchangedObserved, 5);
  assert.equal(run.outcome, "completed");
  assert.ok(!run.clues.some((c) => ["action_result_unknown", "progress_warning"].includes(c.kind)));
  assert.equal(run.clues[0].scope, "historical_observation");
  assert.equal(report.quality.find((r) => r.runId === "other-run").providerAttempts, 1);
});
test("waiting and unknown remain distinct; clues link evidence and propagated parent errors are grouped", () => {
  const { builder, add } = fixture();
  add({ status: "started" });
  add({ spanId: "provider", parentSpanId: "root", event: "model.provider", status: "started" });
  add({
    spanId: "provider",
    parentSpanId: "root",
    event: "model.provider",
    status: "error",
    errorCode: "model_timeout:idle",
    durationMs: 30,
  });
  add({ status: "error", durationMs: 40 });
  add({ event: "action.receipt", actionId: "unknown", attributes: { outcome: "unknown" } });
  add({ event: "action.receipt", actionId: "waiting", attributes: { outcome: "waiting" } });
  add({ event: "run.result", attributes: { outcome: "suspended", reason: "approval" } });
  const report = builder.finish();
  const run = report.quality[0];
  assert.equal(run.failureCandidates, 1);
  assert.deepEqual(run.actionOutcomes, { unknown: 1, waiting: 1 });
  assert.equal(run.progress, null, "missing progress must not be fabricated as zero verified progress");
  assert.ok(run.clues.some((c) => c.kind === "business_wait"));
  const timeout = run.clues.find((c) => c.kind === "model_timeout:idle");
  assert.equal(timeout.evidence[0].spanId, "provider");
  assert.equal(timeout.interpretation, "investigation_hint_not_proven_cause");
  assert.equal(report.errors, 2, "raw error count remains transparent, not an independent-fault count");
});
test("non-span execution failures remain visible and rollback never establishes quality outcome", () => {
  const { builder, add } = fixture();
  add({ event: "run.execution", status: "error", errorCode: "completion_unverified" });
  add({ event: "record.staged.runs", attributes: { outcome: "completed" } });
  add({ event: "db.rollback", spanId: "rollback", parentSpanId: "root", status: "ok", durationMs: 1 });
  const run = builder.finish().quality[0];
  assert.equal(run.outcome, "unknown");
  assert.ok(run.clues.some((c) => c.kind === "completion_unverified"));
});
test("search evidence and blocked tools are visible without becoming dispatch or success", () => {
  const { builder, add } = fixture();
  add({ event: "agent.budget.observed", attributes: { remainingRequests: 2 } });
  add({ event: "agent.budget.observed", attributes: { remainingRequests: 1 } });
  add({ event: "agent.tool.blocked", attributes: { reason: "multiple_tools" } });
  add({
    event: "search.verification",
    status: "error",
    errorCode: "search_results_unverified",
    attributes: { reason: "search_results_missing", resultNodes: 0 },
  });
  const run = builder.finish().quality[0];
  assert.equal(run.remainingRequestsLastObserved, 1);
  assert.equal(run.toolBlockEvents, 1);
  assert.equal(run.dispatchSpans, 0);
  assert.equal(run.outcome, "unknown");
  assert.ok(run.clues.some((clue) => clue.kind === "tool_call_blocked"));
  assert.ok(
    run.clues.some(
      (clue) => clue.kind === "search_results_unverified" && clue.evidence[0].event === "search.verification",
    ),
  );
});

test("budget refusal exposes estimates and available capacity without inventing dispatch or provider charges", () => {
  const { builder, add } = fixture();
  assert.equal(builder.finish().quality.length, 0);
  add({
    event: "model.context.prepared",
    attributes: {
      bytes: 45952,
      systemBytes: 4000,
      estimatedInputTokens: 48000,
      estimatedOutputTokens: 2048,
      workspaceMessages: 1,
    },
  });
  add({
    event: "model.admission.rejected",
    spanId: "refusal",
    attributes: {
      reason: "token_limit",
      currency: "TOKENS",
      requiredMicros: 50048,
      availableMicros: 42134,
      unknownMicros: 0,
      remainingRequests: 4,
      requestLimitReached: false,
      reservationExceedsAvailable: true,
    },
  });
  const run = builder.finish().quality[0];
  assert.equal(run.budgetRefusalEvents, 1);
  assert.equal(run.lastBudgetRefusal.requiredMicros, 50048);
  assert.equal(run.lastBudgetRefusal.availableMicros, 42134);
  assert.equal(run.lastBudgetRefusal.remainingRequests, 4);
  assert.equal(run.lastBudgetRefusal.unknownMicros, 0);
  assert.equal(run.lastBudgetRefusal.requestLimitReached, false);
  assert.equal(run.lastBudgetRefusal.reservationExceedsAvailable, true);
  assert.equal(run.lastBudgetRefusal.overrun, null);
  assert.equal(run.lastBudgetRefusal.settledMicros, null, "absent is not zero");
  assert.equal(run.lastProviderContext.bytes, 45952);
  assert.equal(run.providerAttempts, 0);
  assert.equal(run.dispatchSpans, 0);
  assert.equal(run.outcome, "unknown");
  assert.ok(run.clues.some((c) => c.kind === "local_budget_refusal" && c.evidence[0].spanId === "refusal"));
});

test("integrity distinguishes no data, missing starts/parents, cycles and directory-wide write failures", () => {
  const { builder, add } = fixture();
  assert.equal(traceIntegrity(builder.finish()).status, "no_data");
  add({ status: "started" });
  add({ status: "ok", durationMs: 2 });
  assert.equal(traceIntegrity(builder.finish()).status, "no_observed_gaps");
  add({ spanId: "missing-start", status: "ok", durationMs: 1, parentSpanId: "missing-parent" });
  add({ spanId: "a", parentSpanId: "b", status: "started" });
  add({ spanId: "b", parentSpanId: "a", status: "started" });
  const report = builder.finish();
  assert.equal(report.cyclicParents.length, 2, "a missing parent is not a cycle");
  const integrity = traceIntegrity(report, { damagedLines: 1, changedFiles: 2, writeFailures: 3 });
  assert.equal(integrity.status, "gaps_detected");
  for (const name of [
    "missing_starts",
    "missing_parents",
    "cyclic_parents",
    "damaged_lines",
    "changing_files",
    "reported_write_failures",
  ])
    assert.ok(integrity.reasons.some((r) => r.kind === name));
});

test("quality uses event order rather than scan order and marks bounded metadata as incomplete", () => {
  const { builder, add } = fixture();
  add({ event: "action.receipt", actionId: "action", sequence: 20, attributes: { outcome: "succeeded" } });
  add({ event: "action.receipt", actionId: "action", sequence: 10, attributes: { outcome: "unknown" } });
  assert.deepEqual(builder.finish().quality[0].actionOutcomes, { succeeded: 1 });
  for (let i = 0; i < 50001; i++) add({ event: "context.prepared" });
  const report = builder.finish();
  assert.equal(report.limited, true);
  assert.ok(report.quality[0].contexts < 50001);
  assert.ok(traceIntegrity(report).reasons.some((r) => r.kind === "metadata_limited"));
});
