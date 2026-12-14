import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { WorkspacePages } from "../apps/browser-worker/src/workbench/pages.ts";
import { gatewayServer } from "../apps/browser-worker/src/workbench/server.ts";
import type {
  BrowserAction,
  PageState,
  TaskContract,
  ToolReceipt,
} from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";

test("durable form plans, capability errors and fresh gateway completion fencing", {
  timeout: 90000,
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_forms_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  const site = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(
      '<form role="search" action="/search" method="get"><input type="search" name="q" id="query" aria-label="Search jobs"><button>Search</button></form><form><label>Name<input id="name" required></label><label>Country<select id="country" required><option value="">Choose</option><option>Portugal</option></select></label><button>Submit</button></form>',
    );
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const address = site.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(`${process.cwd()}/.data/forms-test-`);
  const pages = new WorkspacePages(root, [origin]);
  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  try {
    const gateway = await server.listen({ host: "127.0.0.1", port: 0 });
    const post = async <T>(path: string, body: object, status = 200): Promise<T> => {
      const response = await fetch(gateway + path, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, status, await response.clone().text());
      return response.json() as Promise<T>;
    };
    const task: TaskContract = {
      version: 1,
      kind: "fill_form",
      source: "explicit",
      forbidSubmission: true,
      requiredFields: [
        { field: "name", value: "Example" },
        { field: "country", value: "Portugal" },
      ],
    };
    for (const changeBeforeComplete of [false, true]) {
      const profile = await runtime.createProfile(meta(), "form");
      const conv = await runtime.createConversation(meta(), profile, "form");
      const id = await runtime.message(
        conv,
        meta((await runtime.view(conv)).conversation.version),
        "填写申请表，Name=Example；Country=Portugal。不要提交。",
        task,
      );
      await assert.rejects(
        runtime.message(conv, meta((await runtime.view(conv)).conversation.version), "只读检查", {
          ...task,
          kind: "inspect_form",
          requiredFields: [],
        }),
        /task_contract_immutable/,
      );
      const e = await runtime.start(id);
      assert.ok(e);
      const base = { runId: id, epoch: e.run.epoch };
      const act = (action: BrowserAction) =>
        post<ToolReceipt>("/action", { ...base, toolCallId: randomUUID(), action });
      const observe = () => post<PageState>("/observe", base);
      const field = async (key: string) => {
        const item = (await observe()).elements.find((f) => f.control?.key === key);
        assert.ok(item);
        return item.target;
      };
      await post("/acquire", base);
      await act({ type: "navigate", url: origin });
      await observe();
      const blocked = await post<ToolReceipt>("/action", {
        ...base,
        toolCallId: randomUUID(),
        trustedSearch: true,
        action: { type: "fill", target: await field("name"), text: "Example" },
      });
      assert.equal(blocked.isError, true);
      assert.match(blocked.result, /form_plan_required/, "client cannot label a profile field as search");
      const searchAction = {
        ...base,
        toolCallId: randomUUID(),
        action: { type: "fill", target: await field("query"), text: "frontend" },
      };
      const searchReceipt = await post<ToolReceipt>("/action", searchAction);
      assert.equal(searchReceipt.result, "frontend");
      assert.equal(searchReceipt.isError, false);
      assert.equal(await runtime.formPlan(id), undefined, "search does not create a form plan");
      await observe();
      assert.deepEqual(
        await post<ToolReceipt>("/action", searchAction),
        searchReceipt,
        "settled search replay must not re-inspect stale targets or repeat the write",
      );
      const plan = [
        { field: "name", value: "Example" },
        { field: "country", value: "Portugal" },
      ];
      await act({ type: "form_plan", fields: plan });
      const declaration = (await runtime.view(conv)).actions.find((a) => a.request.type === "form_plan");
      assert.ok(declaration);
      assert.equal(
        (
          await runtime.prepareAction(id, e.run.epoch, declaration.toolCallId, {
            type: "form_plan",
            fields: plan,
          })
        ).id,
        declaration.id,
        "JSONB property ordering does not break idempotent replay",
      );
      const restarted = new Runtime(store, runtime.workspaceId, randomUUID);
      assert.deepEqual((await restarted.formPlan(id))?.fields, plan, "plan survives executor replacement");
      await post(
        "/action",
        {
          ...base,
          toolCallId: randomUUID(),
          action: { type: "form_plan", fields: [{ field: "name", value: "different" }] },
        },
        409,
      );
      const unsupported = await act({ type: "fill", target: await field("country"), text: "Portugal" });
      assert.equal(unsupported.state, "done");
      assert.equal(unsupported.isError, true);
      assert.match(unsupported.result, /unsupported_control_action/);
      assert.equal(
        (await runtime.view(conv)).approvals.length,
        0,
        "unsupported actions never become approvals",
      );
      assert.equal((await runtime.getExecution(id)).run.status, "running");
      await act({ type: "fill", target: await field("name"), text: "Example" });
      assert.equal(
        JSON.parse((await act({ type: "verify_form" })).result).complete,
        false,
        "missing selection blocks completion",
      );
      const selected = await act({ type: "select_option", target: await field("country"), text: "Portugal" });
      assert.equal(selected.result, "Portugal", JSON.stringify(selected));
      const verified = await act({ type: "verify_form" });
      assert.equal(JSON.parse(verified.result).complete, true, verified.result);
      if (changeBeforeComplete)
        await pages.pages.get(e.session.id)?.page.locator("#name").fill("page changed");
      await post("/complete", {
        ...base,
        status: "completed",
        summary: "Filled draft, not submitted",
        error: null,
      });
      const finished = await runtime.getExecution(id);
      assert.equal(finished.run.status, changeBeforeComplete ? "suspended" : "completed");
      if (changeBeforeComplete)
        assert.equal(finished.lease.state, "idle", "failed form proof does not grant human control");
    }
    const profile = await runtime.createProfile(meta(), "readonly");
    const conv = await runtime.createConversation(meta(), profile, "readonly");
    const id = await runtime.message(
      conv,
      meta((await runtime.view(conv)).conversation.version),
      "检查表单，不得声称已经填写",
      { ...task, kind: "inspect_form", requiredFields: [] },
    );
    let e = await runtime.start(id);
    assert.ok(e);
    let base = { runId: id, epoch: e.run.epoch };
    const act = (action: BrowserAction) =>
      post<ToolReceipt>("/action", { ...base, toolCallId: randomUUID(), action });
    await post("/acquire", base);
    await act({ type: "navigate", url: origin });
    const name = async () => {
      const page = await post<PageState>("/observe", base);
      const field = page.elements.find((f) => f.control?.key === "name");
      assert.ok(field);
      assert.equal(field.control?.valueState, "empty");
      assert.equal(page.task?.kind, "inspect_form");
      return field.target;
    };
    const denied = await act({ type: "fill", target: await name(), text: "Do not write" });
    assert.match(denied.result, /task_action_forbidden/);
    assert.equal((await act({ type: "extract", target: await name() })).result, "");
    assert.equal((await act({ type: "extract", target: await name() })).result, "");
    const blocked = await act({ type: "extract", target: await name() });
    assert.match(blocked.result, /repeated_action_blocked/);
    assert.equal((await runtime.getExecution(id)).run.status, "running", "one bounded recovery opportunity");
    await act({ type: "extract", target: await name() });
    assert.equal((await runtime.getExecution(id)).run.reason, "no_progress");
    assert.equal((await runtime.getExecution(id)).lease.state, "idle");
    await runtime.message(conv, meta((await runtime.view(conv)).conversation.version), "报告页面核查结果");
    assert.equal(
      (await runtime.getExecution(id)).run.task?.kind,
      "inspect_form",
      "substep preserves contract",
    );
    await runtime.control(id, meta((await runtime.view(conv)).conversation.version), "resume");
    await runtime.reconcileControls(async () => {});
    e = await runtime.start(id);
    assert.ok(e);
    base = { runId: id, epoch: e.run.epoch };
    await runtime.checkpoint(id, e.run.epoch, [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "budget-closeout",
            name: "request_handoff",
            arguments: { prompt: "budget" },
          },
        ],
      },
    ]);
    await runtime.pauseExecution(id, e.run.epoch, "预算不足，无需接管", "budget");
    const checkpoint = await runtime.recovery.checkpoint(id);
    assert.deepEqual(checkpoint.at(-1), {
      role: "toolResult",
      toolCallId: "budget-closeout",
      toolName: "request_handoff",
      content: [
        {
          type: "text",
          text: "Execution paused (budget); requested work remains incomplete. Continue from fresh evidence after explicit resume.",
        },
      ],
      details: { pauseReason: "budget" },
      isError: true,
      timestamp: (checkpoint.at(-1) as { timestamp: number }).timestamp,
    });
    await runtime.reconcileControls(async () => {});
    assert.equal((await runtime.getExecution(id)).run.reason, "budget");
    assert.equal((await runtime.getExecution(id)).lease.state, "idle");
    await runtime.control(id, meta((await runtime.view(conv)).conversation.version), "resume");
    await runtime.reconcileControls(async () => {});
    e = await runtime.start(id);
    assert.ok(e);
    base = { runId: id, epoch: e.run.epoch };
    await post("/complete", {
      ...base,
      status: "completed",
      summary: "只读检查结束，表单未改动。",
      error: null,
    });
    assert.equal((await runtime.getExecution(id)).run.status, "completed");
  } finally {
    await server.close();
    await pages.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.pool.end();
    await rm(root, { recursive: true, force: true });
  }
});
