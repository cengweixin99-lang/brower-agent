import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dispatchRun } from "../../../apps/api/src/workbench/dispatch.ts";
import { bridgeTrace } from "../../../apps/desktop/src/diagnostics.ts";
import type { Outbox } from "../../contracts/src/workbench/index.ts";
import {
  context,
  correlation,
  emit,
  errorFields,
  safeAttributes,
  span,
  type TraceEvent,
  toolReference,
  traceHeaders,
} from "./index.ts";

test("safe metadata, hashed opaque tool IDs and coded errors never expose raw values", () => {
  assert.deepEqual(
    safeAttributes({
      outcome: "SECRET",
      reason: "SECRET",
      characters: Number.NaN,
      count: -1,
      elements: 2,
      truncated: true,
    }),
    { elements: 2, truncated: true },
  );
  assert.deepEqual(
    safeAttributes({
      reason: "token_limit",
      currency: "TOKENS",
      estimatedInputTokens: 48000,
      estimatedOutputTokens: 2048,
      requiredMicros: 50048,
      availableMicros: 42134,
      unknownMicros: 0,
      remainingRequests: 4,
      requestLimitReached: false,
      reservationExceedsAvailable: true,
      systemBytes: 2000,
    }),
    {
      reason: "token_limit",
      currency: "TOKENS",
      estimatedInputTokens: 48000,
      estimatedOutputTokens: 2048,
      requiredMicros: 50048,
      availableMicros: 42134,
      unknownMicros: 0,
      remainingRequests: 4,
      requestLimitReached: false,
      reservationExceedsAvailable: true,
      systemBytes: 2000,
    },
  );
  assert.deepEqual(
    safeAttributes({
      currency: "SECRET",
      estimatedInputTokens: NaN,
      availableMicros: -1,
      userBytes: Infinity,
    }),
    {},
  );
  assert.equal(correlation({ toolCallId: "SECRET", actionId: "SECRET" }).toolCallId, toolReference("SECRET"));
  assert.equal(correlation({ toolCallId: "SECRET", actionId: "SECRET" }).actionId, undefined);
  assert.equal(
    errorFields(new Error("search_target_not_actionable:SECRET")).errorCode,
    "search_target_not_actionable",
  );
  assert.equal(errorFields(new Error("model_timeout:idle")).errorCode, "model_timeout:idle");
  assert.equal(
    errorFields(new Error("model_stream_provider_error:authentication:SECRET")).errorCode,
    "model_stream_provider_error",
  );
  assert.deepEqual(
    safeAttributes({ providerCategory: "authentication", responseStatus: 401, networkCode: "ECONNRESET" }),
    { providerCategory: "authentication", responseStatus: 401, networkCode: "ECONNRESET" },
  );
  assert.deepEqual(safeAttributes({ providerCategory: "SECRET", networkCode: "SECRET" }), {});
  assert.equal(errorFields(new Error("SECRET")).errorCode, undefined);
  assert.equal(
    errorFields(Object.assign(new Error('{"private":"SECRET"}'), { code: "search_results_unverified" }))
      .errorCode,
    "search_results_unverified",
  );
  assert.equal(
    errorFields(new Error("stale_observation:document_changed:SECRET")).errorCode,
    "stale_observation",
  );
  assert.deepEqual(
    safeAttributes({
      reason: "search_results_missing",
      resultNodes: 0,
      responseStatus: 200,
      pageReadable: true,
    }),
    { reason: "search_results_missing", resultNodes: 0, responseStatus: 200, pageReadable: true },
  );
  assert.deepEqual(safeAttributes({ reason: "SECRET", resultNodes: Number.NaN, responseStatus: -1 }), {});
  assert.ok(
    !JSON.stringify(errorFields(new Error("SECRET\n    at /private/SECRET.js:1:2"))).includes("SECRET"),
  );
  assert.equal(
    errorFields(Object.assign(new Error("private database detail"), { code: "40P01" })).errorCode,
    "40P01",
  );
  assert.equal(
    errorFields(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("private host"), { code: "ECONNREFUSED" }),
      }),
    ).errorCode,
    "ECONNREFUSED",
  );
});

test("durable dispatch, retries, legacy outbox and native HTTP share sanitized provenance", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pba-dispatch-"));
  const old = process.env.PBA_TRACE_DIR;
  const enabled = process.env.PBA_TRACE_ENABLED;
  process.env.PBA_TRACE_DIR = dir;
  process.env.PBA_TRACE_ENABLED = "true";
  const server = createServer((request, response) => {
    const trace = bridgeTrace(request, response);
    trace.correlate({ sessionId: randomUUID(), secret: "SECRET" });
    if (request.url === "/workbench-control") {
      response.destroy();
      return;
    }
    if (request.url === "/workbench-page") {
      trace.error();
      response.writeHead(400).end();
    } else response.writeHead(204).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const runId = randomUUID();
  const item: Outbox = { id: runId, runId, workspaceId: randomUUID(), delivered: false };
  try {
    await span("api", "message", { runId }, async () => {
      const scope = context();
      assert.ok(scope);
      item.trace = { traceId: scope.traceId, spanId: scope.spanId };
    });
    let delivered = 0;
    let carrier: { traceId: string; spanId: string } | undefined;
    await dispatchRun(
      item,
      async (_id, trace) => {
        carrier = trace;
      },
      async () => {
        delivered++;
      },
    );
    assert.ok(carrier);
    assert.equal(carrier.traceId, item.trace?.traceId);
    for (const attempt of [1, 2]) {
      await span("worker", "activity.execute", { ...carrier, runId, attempt }, async () => {
        await span("gateway", "desktop.call", {}, async () => {
          const response = await fetch(`http://127.0.0.1:${address.port}/ping`, {
            method: "POST",
            headers: traceHeaders(),
          });
          assert.equal(response.headers.get("x-pba-trace-id"), carrier?.traceId);
          assert.equal(response.status, 204);
        });
      });
    }
    await span("gateway", "desktop.failure", { ...carrier, runId }, async () => {
      const response = await fetch(`http://127.0.0.1:${address.port}/workbench-page`, {
        method: "POST",
        headers: traceHeaders(),
      });
      assert.equal(response.status, 400);
      await assert.rejects(
        fetch(`http://127.0.0.1:${address.port}/workbench-control`, {
          method: "POST",
          headers: traceHeaders(),
        }),
      );
    });
    await assert.rejects(
      dispatchRun(
        item,
        async () => {
          throw new Error("SECRET");
        },
        async () => {
          delivered++;
        },
      ),
    );
    assert.equal(delivered, 1, "failed scheduling never acknowledges outbox");
    const legacy = { ...item };
    delete legacy.trace;
    await dispatchRun(
      legacy,
      async () => {
        emit("api", "legacy", "info");
      },
      async () => {},
    );
    const raw = (
      await Promise.all((await readdir(dir)).map((file) => readFile(join(dir, file), "utf8")))
    ).join("");
    assert.ok(!raw.includes("SECRET"));
    const events = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TraceEvent);
    const native = events.filter((e) => e.service === "desktop" && e.status === "ok");
    assert.equal(native.length, 2);
    assert.equal(events.filter((e) => e.service === "desktop" && e.status === "error").length, 2);
    assert.ok(events.some((e) => e.errorCode === "bridge_aborted"));
    for (const e of native) {
      assert.equal(e.runId, runId);
      assert.ok(events.some((parent) => parent.spanId === e.parentSpanId && parent.event === "desktop.call"));
    }
    assert.equal(new Set(events.filter((e) => e.event === "activity.execute").map((e) => e.spanId)).size, 2);
    assert.ok(events.some((e) => e.event === "legacy" && e.traceId !== carrier?.traceId));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (old === undefined) delete process.env.PBA_TRACE_DIR;
    else process.env.PBA_TRACE_DIR = old;
    if (enabled === undefined) delete process.env.PBA_TRACE_ENABLED;
    else process.env.PBA_TRACE_ENABLED = enabled;
    await rm(dir, { recursive: true, force: true });
  }
});
