import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RuntimeError } from "@pba/contracts/workbench";
import { span, validId } from "@pba/diagnostics";
import { createWorkbenchStore } from "@pba/persistence/workbench";
import { Runtime, WorkspaceRegistry } from "@pba/runtime";
import { Context } from "@temporalio/activity";
import { NativeConnection, Worker } from "@temporalio/worker";
import { createExecution, type ExecutionBoundary } from "./activity.ts";
import { LocalOrchestrator } from "./local-orchestrator.ts";
import { executionModel } from "./model.ts";

export async function runWorker(boundary?: ExecutionBoundary) {
  const schema = process.env.PBA_WORKBENCH_SCHEMA ?? "wb_local";
  const queue = process.env.PBA_WORKBENCH_QUEUE ?? schema;
  if (!queue.startsWith("wb_")) throw new Error("Use a dedicated workbench queue");
  const store = createWorkbenchStore(process.env, schema);
  await store.initialize();
  const defaultWorkspaceId = process.env.PBA_WORKSPACE_ID ?? "00000000-0000-4000-8000-000000000001";
  const runtime = new Runtime(store, defaultWorkspaceId, randomUUID);
  const projectRoot = process.env.PBA_PROJECT_ROOT?.trim() || process.cwd();
  const dataDir = process.env.PBA_DATA_DIR?.trim() || path.join(projectRoot, ".data");
  const registry = new WorkspaceRegistry({ dataDir, defaultWorkspaceId });
  const runtimeCache = new Map<string, Runtime>([[defaultWorkspaceId, runtime]]);
  const runWorkspaceCache = new Map<string, string>();
  const runtimeForWorkspace = (workspaceId: string): Runtime => {
    let cached = runtimeCache.get(workspaceId);
    if (!cached) {
      cached = new Runtime(store, workspaceId, randomUUID);
      runtimeCache.set(workspaceId, cached);
    }
    return cached;
  };
  const allRuntimes = async (): Promise<Runtime[]> => {
    const workspaces = await registry.list();
    return workspaces.map((workspace) => runtimeForWorkspace(workspace.id));
  };
  const resolveRuntime = async (runId: string): Promise<Runtime> => {
    const cachedWorkspace = runWorkspaceCache.get(runId);
    if (cachedWorkspace) {
      const target = runtimeForWorkspace(cachedWorkspace);
      try {
        await target.getExecution(runId);
        return target;
      } catch (error) {
        if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
        runWorkspaceCache.delete(runId);
      }
    }
    try {
      await runtime.getExecution(runId);
      runWorkspaceCache.set(runId, defaultWorkspaceId);
      return runtime;
    } catch (error) {
      if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
    }
    for (const workspace of await registry.list()) {
      if (workspace.id === defaultWorkspaceId) continue;
      const candidate = runtimeForWorkspace(workspace.id);
      try {
        await candidate.getExecution(runId);
        runWorkspaceCache.set(runId, workspace.id);
        return candidate;
      } catch (error) {
        if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
      }
    }
    return runtime;
  };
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
    { registry, resolveRuntime },
  );
  if (process.env.PBA_ORCHESTRATOR === "local") {
    const orchestrator = new LocalOrchestrator({
      runtime,
      runtimes: allRuntimes,
      executeRun: async (runId, trace, signal, attempt) => {
        const parent = trace && validId(trace.traceId) && validId(trace.spanId) ? trace : undefined;
        return span("worker", "activity.execute", { ...parent, runId, attempt }, () =>
          execute(runId, signal, attempt > 1),
        );
      },
    });
    let resolveShutdown: (() => void) | undefined;
    const shutdownSignal = new Promise<void>((resolve) => {
      resolveShutdown = resolve;
    });
    const onShutdown = () => {
      resolveShutdown?.();
    };
    process.once("SIGTERM", onShutdown);
    process.once("SIGINT", onShutdown);
    orchestrator.start();
    try {
      await shutdownSignal;
    } finally {
      process.off("SIGTERM", onShutdown);
      process.off("SIGINT", onShutdown);
      await orchestrator.stop();
      await store.close();
    }
    return;
  }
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
