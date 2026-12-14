import assert from "node:assert/strict";
import { test } from "node:test";
import { createReport, validEvent } from "./report.mjs";

const base = {
  version: 1,
  time: "2026-01-01T00:00:00.000Z",
  processInstanceId: "process",
  sequence: 1,
  traceId: "trace",
  service: "fixture",
  event: "work",
  status: "info",
};
test("report resolves out-of-order spans, outcomes only after commit, and missing parents", () => {
  const report = createReport();
  const add = (e) => report.add({ ...base, ...e });
  add({ spanId: "child", parentSpanId: "parent", status: "ok", durationMs: 90 });
  add({ spanId: "child", parentSpanId: "parent", status: "started" });
  add({ spanId: "parent", status: "started" });
  add({ spanId: "parent", status: "ok", durationMs: 100 });
  add({ spanId: "hung", parentSpanId: "lost", status: "started" });
  add({
    spanId: "rollback",
    event: "record.staged.runs",
    runId: "rolled-back",
    attributes: { outcome: "completed" },
  });
  add({
    spanId: "committed",
    event: "record.staged.runs",
    runId: "waiting",
    attributes: { outcome: "suspended", reason: "approval" },
  });
  add({ spanId: "commit", parentSpanId: "committed", event: "db.commit", status: "ok", durationMs: 1 });
  add({ spanId: "unknown", event: "action.receipt", attributes: { outcome: "unknown" } });
  const result = report.finish();
  assert.equal(result.incomplete.length, 1);
  assert.equal(result.spans.find((s) => s.spanId === "child").depth, 1);
  assert.equal(result.outcomes.length, 1);
  assert.equal(result.outcomes[0].outcome, "suspended");
  assert.ok(result.signals.some((e) => e.attributes?.outcome === "unknown"));
  assert.equal(result.timings.find((s) => s.event === "work").p95Ms, 100);
  assert.ok(result.missingParents.some((s) => s.spanId === "hung"));
  assert.equal(result.errors, 0, "waiting/unknown are not fabricated transport errors");
});
test("report rejects malformed records and bounds cycles", () => {
  assert.equal(Boolean(validEvent(null)), false);
  assert.equal(Boolean(validEvent({ ...base, spanId: "x", durationMs: -1 })), false);
  assert.equal(Boolean(validEvent({ ...base, spanId: "x", status: "bad" })), false);
  for (const fields of [
    { time: "invalid" },
    { errorCode: {} },
    { frames: "not-an-array" },
    { attributes: { count: {} } },
  ])
    assert.equal(Boolean(validEvent({ ...base, spanId: "x", ...fields })), false);
  const report = createReport();
  report.add({ ...base, spanId: "a", parentSpanId: "b", status: "started" });
  report.add({ ...base, spanId: "b", parentSpanId: "a", status: "started" });
  assert.ok(report.finish().spans.every((s) => s.depth < 3));
});
