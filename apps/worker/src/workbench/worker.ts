import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { span, validId } from "@pba/diagnostics";
import { createWorkbenchStore } from "@pba/persistence/workbench";
import { Runtime } from "@pba/runtime";
import { Context } from "@temporalio/activity";
import { NativeConnection, Worker } from "@temporalio/worker";
import { createExecution, type ExecutionBoundary } from "./activity.ts";
import { executionModel } from "./model.ts";

export async function runWorker(boundary?: ExecutionBoundary) {
  const schema = process.env.PBA_WORKBENCH_SCHEMA ?? "wb_local";
  const queue = process.env.PBA_WORKBENCH_QUEUE ?? schema;
  if (!queue.startsWith("wb_")) throw new Error("Use a dedicated workbench queue");
  const store = createWorkbenchStore(process.env, schema);
  await store.initialize();
  const runtime = new Runtime(
    store,
    process.env.PBA_WORKSPACE_ID ?? "00000000-0000-4000-8000-000000000001",
    randomUUID,
  );
  const token = process.env.PBA_WORKBENCH_TOKEN;
  const origin = process.env.PBA_MOCK_ORIGIN;
  if (!token) throw new Error("Missing gateway token");
  const model = executionModel(process.env);
  const execute = createExecution(
    runtime,
    `http://127.0.0.1:${process.env.PBA_WORKBENCH_GATEWAY_PORT ?? 34101}`,
    token,
    origin ?? "",
    boundary,
    undefined,
    undefined,
    model,
    `http://127.0.0.1:${process.env.PBA_WORKBENCH_API_PORT ?? 34100}`,
  );
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233",
  });
  const worker = await Worker.create({
    connection,
    namespace: process.env.TEMPORAL_NAMESPACE ?? "default",
    taskQueue: queue,
    workflowsPath: fileURLToPath(new URL("./workflow.ts", import.meta.url)),
    activities: {
      async executeWorkbenchRun(runId: string, trace?: { traceId: string; spanId: string }) {
        const context = Context.current();
        const timer = setInterval(() => context.heartbeat(), 2000);
        try {
          const parent = trace && validId(trace.traceId) && validId(trace.spanId) ? trace : undefined;
          return await span(
            "worker",
            "activity.execute",
            { ...parent, runId, attempt: context.info.attempt },
            () => execute(runId, context.cancellationSignal, context.info.attempt > 1),
          );
        } finally {
          clearInterval(timer);
        }
      },
    },
  });
  try {
    await worker.run();
  } finally {
    await connection.close();
    await store.close();
  }
}
