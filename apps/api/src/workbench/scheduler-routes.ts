import {
  type CreateScheduledTaskInput,
  RuntimeError,
  record,
  type ScheduledTask,
  type ScheduledTaskListResponse,
  type ScheduledTaskRunsResponse,
  type ScheduledTaskSessionMode,
  type ScheduledTaskTriggerResponse,
  type TaskSchedule,
  text,
  type UpdateScheduledTaskInput,
  uuid,
} from "@pba/contracts/workbench";
import type { Runtime, WorkspaceRegistry } from "@pba/runtime";
import type { FastifyInstance } from "fastify";

export interface SchedulerRoutesDeps {
  runtime: Runtime;
  registry?: WorkspaceRegistry;
  runtimeFor: (workspaceId?: string) => Promise<Runtime>;
  resolveRequestRuntime: (request: { headers: Record<string, unknown>; query: unknown }) => Promise<Runtime>;
  registerRunWorkspace: (runId: string, workspaceId: string) => void;
  now?: () => number;
}

function queryParam(query: unknown, key: string): string | undefined {
  if (!query || typeof query !== "object") return undefined;
  const raw = (query as Record<string, unknown>)[key];
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function headerWorkspaceId(headers: Record<string, unknown>): string | undefined {
  const raw = headers["x-pba-workspace-id"];
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function parseCreateInput(body: Record<string, unknown>): CreateScheduledTaskInput {
  const input: CreateScheduledTaskInput = {
    name: body.name as string,
    prompt: body.prompt as string,
    schedule: body.schedule as CreateScheduledTaskInput["schedule"],
  };
  if (body.workspaceId !== undefined && body.workspaceId !== null && body.workspaceId !== "") {
    input.workspaceId = text(body.workspaceId, 128).trim();
  }
  if (body.sessionMode !== undefined) {
    input.sessionMode = body.sessionMode as ScheduledTaskSessionMode;
  }
  if (body.conversationId !== undefined) {
    input.conversationId =
      body.conversationId === null || body.conversationId === "" ? null : String(body.conversationId);
  }
  if (body.timezone !== undefined && body.timezone !== null && body.timezone !== "") {
    input.timezone = String(body.timezone);
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") throw new RuntimeError("invalid_scheduled_task_enabled", 400);
    input.enabled = body.enabled;
  }
  return input;
}

function parseUpdateInput(body: Record<string, unknown>): UpdateScheduledTaskInput {
  const input: UpdateScheduledTaskInput = {};
  if (body.name !== undefined) input.name = body.name as string;
  if (body.prompt !== undefined) input.prompt = body.prompt as string;
  if (body.schedule !== undefined) {
    input.schedule = body.schedule as TaskSchedule;
  }
  if (body.sessionMode !== undefined) {
    input.sessionMode = body.sessionMode as ScheduledTaskSessionMode;
  }
  if (body.conversationId !== undefined) {
    input.conversationId =
      body.conversationId === null || body.conversationId === "" ? null : String(body.conversationId);
  }
  if (body.timezone !== undefined) {
    input.timezone = String(body.timezone);
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") throw new RuntimeError("invalid_scheduled_task_enabled", 400);
    input.enabled = body.enabled;
  }
  return input;
}

export function registerSchedulerRoutes(server: FastifyInstance, deps: SchedulerRoutesDeps): void {
  const { runtime, registry, runtimeFor, resolveRequestRuntime, registerRunWorkspace } = deps;
  const currentNow = () => (deps.now ? deps.now() : Date.now());

  async function resolveTaskRuntime(
    taskId: string,
    request: { headers: Record<string, unknown>; query: unknown },
  ): Promise<Runtime> {
    const explicitQueryWs = queryParam(request.query, "workspaceId");
    if (explicitQueryWs) {
      const target = await runtimeFor(explicitQueryWs);
      const found = await target.schedules.get(taskId, currentNow());
      if (!found) throw new RuntimeError("scheduled_task_not_found", 404);
      return target;
    }

    const preferredId = headerWorkspaceId(request.headers);
    const checked = new Set<string>();

    if (preferredId) {
      try {
        const preferred = await runtimeFor(preferredId);
        checked.add(preferred.workspaceId);
        if (await preferred.schedules.get(taskId, currentNow())) return preferred;
      } catch (error) {
        if (!(error instanceof RuntimeError && error.statusCode === 404)) throw error;
      }
    }

    if (!checked.has(runtime.workspaceId)) {
      checked.add(runtime.workspaceId);
      if (await runtime.schedules.get(taskId, currentNow())) return runtime;
    }

    if (registry) {
      for (const ws of await registry.list()) {
        if (checked.has(ws.id)) continue;
        checked.add(ws.id);
        const candidate = await runtimeFor(ws.id);
        if (await candidate.schedules.get(taskId, currentNow())) return candidate;
      }
    }

    throw new RuntimeError("scheduled_task_not_found", 404);
  }

  server.get<{ Querystring: { scope?: string; workspaceId?: string } }>(
    "/scheduled-tasks",
    async (request): Promise<ScheduledTaskListResponse> => {
      const nowMs = currentNow();
      const scope = queryParam(request.query, "scope");
      if (scope === "all") {
        if (!registry) {
          return { tasks: await runtime.schedules.list(nowMs) };
        }
        const tasks: ScheduledTask[] = [];
        for (const ws of await registry.list()) {
          const wsRuntime = await runtimeFor(ws.id);
          tasks.push(...(await wsRuntime.schedules.list(nowMs)));
        }
        tasks.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        return { tasks };
      }
      const activeRuntime = await resolveRequestRuntime(request);
      return { tasks: await activeRuntime.schedules.list(nowMs) };
    },
  );

  server.post("/scheduled-tasks", async (request, reply) => {
    const body = record(request.body);
    const input = parseCreateInput(body);
    const targetRuntime = input.workspaceId
      ? await runtimeFor(input.workspaceId)
      : await resolveRequestRuntime(request);
    const created = await targetRuntime.schedules.create(input, currentNow());
    return reply.code(201).send(created);
  });

  server.patch<{ Params: { id: string } }>("/scheduled-tasks/:id", async (request) => {
    const id = uuid(request.params.id);
    const body = record(request.body);
    const input = parseUpdateInput(body);
    const targetRuntime = await resolveTaskRuntime(id, request);
    return targetRuntime.schedules.update(id, input, currentNow());
  });

  server.delete<{ Params: { id: string } }>("/scheduled-tasks/:id", async (request) => {
    const id = uuid(request.params.id);
    const targetRuntime = await resolveTaskRuntime(id, request);
    const deleted = await targetRuntime.schedules.remove(id);
    if (!deleted) throw new RuntimeError("scheduled_task_not_found", 404);
    return { ok: true };
  });

  const handleRunNow = async (request: {
    params: { id: string };
    headers: Record<string, unknown>;
    query: unknown;
  }): Promise<ScheduledTaskTriggerResponse> => {
    const id = uuid(request.params.id);
    const targetRuntime = await resolveTaskRuntime(id, request);
    const result = await targetRuntime.schedules.triggerNow(id, currentNow());
    registerRunWorkspace(result.runId, targetRuntime.workspaceId);
    return result;
  };

  server.post<{ Params: { id: string } }>("/scheduled-tasks/:id/run", handleRunNow);
  server.post<{ Params: { id: string } }>("/scheduled-tasks/:id/run-now", handleRunNow);

  server.get<{ Params: { id: string } }>(
    "/scheduled-tasks/:id/runs",
    async (request): Promise<ScheduledTaskRunsResponse> => {
      const id = uuid(request.params.id);
      const targetRuntime = await resolveTaskRuntime(id, request);
      const runs = await targetRuntime.schedules.runs(id, currentNow());
      return { taskId: id, runs };
    },
  );
}
