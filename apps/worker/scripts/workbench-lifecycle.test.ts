import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Context } from "@temporalio/activity";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";

test("execution segment survives three minutes; cancellation still reaches a live activity", {
  timeout: 240000,
}, async () => {
  const address = process.env.TEMPORAL_ADDRESS ?? "127.0.0.1:7233";
  const namespace = process.env.TEMPORAL_NAMESPACE ?? "default";
  const taskQueue = `wb_lifecycle_${randomUUID()}`;
  const connection = await Connection.connect({ address });
  const native = await NativeConnection.connect({ address });
  const client = new Client({ connection, namespace });
  const attempts: number[] = [];
  let onStarted = () => {};
  let onCancelled = () => {};
  const started = new Promise<void>((resolve) => {
    onStarted = resolve;
  });
  const cancelled = new Promise<void>((resolve) => {
    onCancelled = resolve;
  });
  const handles: ReturnType<typeof client.workflow.getHandle>[] = [];
  try {
    const worker = await Worker.create({
      connection: native,
      namespace,
      taskQueue,
      workflowsPath: fileURLToPath(new URL("../src/workbench/workflow.ts", import.meta.url)),
      activities: {
        async executeWorkbenchRun(runId: string): Promise<"end"> {
          const context = Context.current();
          const heartbeat = setInterval(() => context.heartbeat(), 1000);
          try {
            if (runId === "long") {
              attempts.push(context.info.attempt);
              // Real Temporal wall time: the former 180s start-to-close ceiling
              // would interrupt this healthy, heartbeating execution.
              await delay(181000, undefined, { signal: context.cancellationSignal });
            } else {
              onStarted();
              try {
                await delay(60000, undefined, { signal: context.cancellationSignal });
              } catch (error) {
                if (context.cancellationSignal.aborted) onCancelled();
                throw error;
              }
            }
            return "end";
          } finally {
            clearInterval(heartbeat);
          }
        },
      },
    });
    await worker.runUntil(async () => {
      const long = await client.workflow.start("conversationRun", {
        workflowId: `${taskQueue}/long`,
        taskQueue,
        args: ["long"],
      });
      handles.push(long);
      await long.result();
      assert.deepEqual(attempts, [1], "a healthy long segment must not enter recovery");
      const stopping = await client.workflow.start("conversationRun", {
        workflowId: `${taskQueue}/cancel`,
        taskQueue,
        args: ["cancel"],
      });
      handles.push(stopping);
      await started;
      await stopping.cancel();
      await assert.rejects(stopping.result());
      await cancelled;
    });
  } finally {
    for (const handle of handles) await handle.terminate("lifecycle test cleanup").catch(() => {});
    await native.close();
    await connection.close();
  }
});
