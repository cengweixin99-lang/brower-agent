import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { WorkspacePages } from "../apps/browser-worker/src/workbench/pages.ts";
import { gatewayServer } from "../apps/browser-worker/src/workbench/server.ts";
import { createMockPiModel } from "../packages/agent/src/pi/testing.ts";
import { runWorkbenchPi } from "../packages/agent/src/pi/workbench.ts";
import type {
  Action,
  BrowserAction,
  Execution,
  PageState,
  TaskContract,
  ToolReceipt,
} from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { Runtime } from "../packages/runtime/src/application/runtime.ts";

const fields = Array.from({ length: 22 }, (_, i) => ({
  field: `field${i}`,
  value: `Example ${i}`,
  ...(i === 1 ? { dependsOn: ["field0"] } : {}),
}));

test("section execution: 22 fresh fields, bounded Pi calls, interrupted child, dependencies and submission receipts", {
  timeout: 180000,
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_sections_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  let submissions = 0,
    uploads = 0;
  const fixtureResume = Buffer.from("Fictional local regression resume\n");
  const site = createServer((req, res) => {
    if (req.url === "/upload" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        assert.deepEqual(Buffer.concat(chunks), fixtureResume);
        uploads++;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ name: "resume.txt" }));
      });
      return;
    }
    if (req.url === "/apply" && req.method === "POST") {
      submissions++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ reference: `receipt-${submissions}` }));
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(`<!doctype html><title>Local resume</title><form id="resume" data-job="job-1"><fieldset><legend>Resume</legend>${fields.map((f) => `<label>${f.field}<input id="${f.field}" required></label>`).join("")}<label>Resume file<input type="file" id="file"></label><span id="accepted"></span><button type="button" id="submit">Apply</button></fieldset></form><div id="receipt" hidden></div><script>
      window.writes = {}; window.uploads = 0;
      for (const input of document.querySelectorAll('input:not([type=file])')) input.addEventListener('input', () => {
        window.writes[input.id] = (window.writes[input.id] || 0) + 1;
        if (input.id === 'field0') document.querySelector('#field1').value = '';
      });
      document.querySelector('#file').addEventListener('change', async event => { window.uploads++; const response = await fetch('/upload', { method: 'POST', body: event.target.files[0] }); const accepted = await response.json(); setTimeout(() => document.querySelector('#accepted').textContent = accepted.name, 150); });
      document.querySelector('#submit').addEventListener('click', async () => {
        if (!document.querySelector('#resume').checkValidity()) return;
        const response = await fetch('/apply', {method:'POST'}); const proof = await response.json();
        const el = document.querySelector('#receipt'); el.hidden = false; el.textContent = 'Application received'; el.dataset.job = 'job-1'; el.dataset.reference = proof.reference;
      });
    </script>`);
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const address = site.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(`${process.cwd()}/.data/sections-test-`);
  const pages = new WorkspacePages(root, [origin]);
  const token = randomUUID();
  let crash: "field" | "submission" | "upload" | undefined;
  let crashed: Action | undefined;
  let stopAfterField = false;
  const server = gatewayServer(runtime, pages, token, async (stage, a) => {
    if (stage === "after_settlement" && a.parentId && stopAfterField) {
      stopAfterField = false;
      const execution = await runtime.getExecution(a.runId);
      const view = await runtime.view(execution.run.conversationId);
      await runtime.control(
        a.runId,
        { commandId: randomUUID(), expectedVersion: view.conversation.version },
        "stop",
      );
    }
    if (
      stage === "after_effect" &&
      ((crash === "field" && a.parentId) ||
        (crash === "submission" && a.request.type === "submit_application") ||
        (crash === "upload" && a.request.type === "upload_file"))
    ) {
      crash = undefined;
      crashed = a;
      throw new Error("injected_gateway_loss");
    }
  });
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  try {
    const gateway = await server.listen({ host: "127.0.0.1", port: 0 });
    const post = async <T>(path: string, body: object, status = 200): Promise<T> => {
      const response = await fetch(gateway + path, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(130000),
      });
      assert.equal(response.status, status, await response.clone().text());
      return response.json() as Promise<T>;
    };
    let e!: Execution;
    const task: TaskContract = {
      version: 1,
      kind: "fill_form",
      source: "explicit",
      forbidSubmission: true,
      requiredFields: fields,
    };
    const start = async (contract = task, profileId?: string) => {
      const profile = profileId ?? (await runtime.createProfile(meta(), "local resume test"));
      const conversation = await runtime.createConversation(meta(), profile, "resume");
      const id = await runtime.message(
        conversation,
        meta((await runtime.view(conversation)).conversation.version),
        "填写全部 22 项简历字段",
        contract,
      );
      const started = await runtime.start(id);
      assert.ok(started);
      e = started;
      await post("/acquire", { runId: id, epoch: e.run.epoch });
    };
    const base = () => ({ runId: e.run.id, epoch: e.run.epoch });
    const act = (action: BrowserAction, toolCallId: string = randomUUID()) =>
      post<ToolReceipt>("/action", { ...base(), toolCallId, action });
    const observe = () => post<PageState>("/observe", base());
    const finish = () =>
      post("/complete", { ...base(), status: "completed", summary: "Verified test result", error: null });
    const stop = async () => {
      await runtime.control(
        e.run.id,
        meta((await runtime.view(e.run.conversationId)).conversation.version),
        "stop",
      );
      await runtime.reconcileControls((execution, mode) => pages.control(execution, mode));
    };
    await start();
    let calls = 0;
    const model = createMockPiModel((context) => {
      calls++;
      const messages = context.messages.filter(
        (m) =>
          m.role === "user" && typeof m.content === "string" && m.content.startsWith("Current workspace:"),
      );
      const latest = messages.at(-1);
      assert.ok(latest?.role === "user" && typeof latest.content === "string");
      const workspace = JSON.parse(latest.content.slice("Current workspace:\n".length)) as {
        page: PageState;
        progress: { instructions: string[] };
      };
      assert.ok(workspace.progress.instructions.includes("Do not submit. Keep every required field."));
      if (workspace.page.url === "about:blank")
        return { tool: "browser_action", args: { action: { type: "navigate", url: origin } } };
      if (!workspace.page.formPlan)
        return { tool: "browser_action", args: { action: { type: "form_plan", fields } } };
      const pending = workspace.page.formState?.fields.filter((f) => f.status !== "verified") ?? [];
      if (pending.length)
        return {
          tool: "browser_action",
          args: { action: { type: "fill_section", fields: pending.slice(0, 8).map((f) => f.field) } },
        };
      const verified = context.messages.some(
        (m) => m.role === "toolResult" && JSON.stringify(m.content).includes("form_verification"),
      );
      return verified
        ? { tool: "finish_task", args: { summary: "22 fields verified; not submitted." } }
        : { tool: "browser_action", args: { action: { type: "verify_form" } } };
    });
    const summary = await runWorkbenchPi(
      model,
      {
        calls: {
          reserve: async () => randomUUID(),
          dispatch: async () => {},
          settle: async () => {},
          cancel: async () => {},
        },
        observe,
        act: (id, action) => act(action, id),
        checkpoint: (messages) => runtime.checkpoint(e.run.id, e.run.epoch, messages),
        handoff: async () => assert.fail("unexpected handoff"),
        requestInput: async () => assert.fail("unexpected input"),
        plan: async () => {
          throw new Error("unexpected chat");
        },
      },
      "填写简历",
      [],
      new AbortController().signal,
      { instructions: ["Do not submit. Keep every required field."], actions: [] },
    );
    assert.match(summary, /22 fields/);
    assert.equal(calls, 7, "one navigation + plan + three sections + verification + completion");
    await finish();
    assert.equal((await runtime.getExecution(e.run.id)).run.status, "completed");
    assert.equal(submissions, 0);
    const first = pages.pages.get(e.session.id);
    assert.ok(first);
    assert.deepEqual(
      await first.page.evaluate(() =>
        Object.values((window as unknown as { writes: Record<string, number> }).writes),
      ),
      Array(22).fill(1),
    );

    // Crash after the browser wrote a child but before its durable receipt.
    await start();
    await act({ type: "navigate", url: origin });
    await observe();
    await act({ type: "form_plan", fields });
    crash = "field";
    await post(
      "/action",
      {
        ...base(),
        toolCallId: "interrupted-section",
        action: { type: "fill_section", fields: fields.slice(0, 8).map((f) => f.field) },
      },
      500,
    );
    assert.ok(crashed?.parentId);
    const replacement = new Runtime(store, runtime.workspaceId, randomUUID);
    const pending = await replacement.permissions.pending(e.run.id);
    // Other direct test calls have unconsumed receipts; locate the composite explicitly.
    assert.ok(pending);
    const parent = (await replacement.forms.actions(e.run.id)).find((a) => a.id === crashed?.parentId);
    assert.ok(parent);
    const recovered = await post<Execution>("/recover", base());
    assert.equal(recovered.run.status, "running");
    e = recovered;
    const resumed = await post<ToolReceipt>("/resume-action", { ...base(), actionId: parent.id });
    assert.equal(JSON.parse(resumed.result).complete, true, resumed.result);
    const page = pages.pages.get(e.session.id);
    assert.ok(page);
    assert.equal(
      await page.page.evaluate(() => (window as unknown as { writes: Record<string, number> }).writes.field0),
      1,
    );
    assert.equal(
      (await replacement.forms.actions(e.run.id)).find((a) => a.id === crashed?.id)?.outcome,
      "succeeded",
    );
    // Section approval resumes the original child before capturing new targets.
    await page.page.locator("#field8").evaluate((el) => el.setAttribute("onchange", "void 0"));
    const waitingSection = await act({ type: "fill_section", fields: ["field8", "field9"] });
    assert.equal(waitingSection.state, "waiting");
    const approvalView = await runtime.view(e.run.conversationId);
    const childApproval = approvalView.approvals.find((a) => a.status === "pending");
    assert.ok(childApproval);
    await runtime.permissions.decide(
      childApproval.id,
      meta(approvalView.conversation.version),
      childApproval.digest,
      "approved",
    );
    const approvedExecution = await runtime.start(e.run.id);
    assert.ok(approvedExecution);
    e = approvedExecution;
    crash = "field";
    await post("/resume-action", { ...base(), actionId: waitingSection.actionId }, 500);
    assert.equal(
      await post<Execution | null>("/recover", base()),
      null,
      "high-impact child needs external result review",
    );
    assert.ok(crashed);
    const unknownView = await runtime.view(e.run.conversationId);
    await runtime.permissions.resolve(
      crashed.id,
      meta(unknownView.conversation.version),
      "occurred",
      "Observed the expected local field value",
    );
    await runtime.permissions.reconcile((execution, mode) => pages.control(execution, mode));
    await runtime.control(
      e.run.id,
      meta((await runtime.view(e.run.conversationId)).conversation.version),
      "resume",
    );
    await runtime.reconcileControls((execution, mode) => pages.control(execution, mode));
    const reviewed = await runtime.start(e.run.id);
    assert.ok(reviewed);
    e = reviewed;
    const resumedSection = await post<ToolReceipt>("/resume-action", {
      ...base(),
      actionId: waitingSection.actionId,
    });
    assert.equal(JSON.parse(resumedSection.result).complete, true, resumedSection.result);
    assert.equal(await page.page.locator("#field9").inputValue(), "Example 9");
    await page.page.locator("#field5").evaluate((el) => {
      if (el instanceof HTMLInputElement) el.setCustomValidity("Invalid resume field");
    });
    assert.equal((await observe()).formState?.fields.find((f) => f.field === "field5")?.status, "invalid");
    // Changing a dependency invalidates the dependent field on a fresh read.
    await page.page.locator("#field0").fill("manual change");
    const changed = await observe();
    assert.equal(changed.formState?.fields[0]?.status, "invalid");
    assert.equal(changed.formState?.fields[1]?.status, "invalid");
    await finish();
    assert.equal(
      (await runtime.getExecution(e.run.id)).run.status,
      "suspended",
      "partial section is never completion",
    );
    await stop();

    // A new action cannot silently overwrite fields after a cyclic dependency declaration.
    await start();
    await act({ type: "navigate", url: origin });
    await observe();
    await act({
      type: "form_plan",
      fields: [
        { field: "field0", value: "Example 0", dependsOn: ["field1"] },
        { field: "field1", value: "Example 1", dependsOn: ["field0"] },
      ],
    });
    const cyclic = await act({ type: "fill_section", fields: ["field0", "field1"] });
    assert.match(cyclic.result, /form_dependency_cycle/);
    assert.equal(await pages.pages.get(e.session.id)?.page.locator("#field0").inputValue(), "");
    await stop();

    // Revocation is checked between child actions; later fields stay untouched.
    await start();
    await act({ type: "navigate", url: origin });
    await observe();
    await act({ type: "form_plan", fields });
    stopAfterField = true;
    await act({ type: "fill_section", fields: ["field0", "field1", "field2"] });
    await runtime.reconcileControls((execution, mode) => pages.control(execution, mode));
    assert.equal((await runtime.getExecution(e.run.id)).run.status, "stopped");
    assert.equal(await pages.pages.get(e.session.id)?.page.locator("#field0").inputValue(), "Example 0");
    assert.equal(await pages.pages.get(e.session.id)?.page.locator("#field1").inputValue(), "");

    // Authorized attachment, guarded submission, and response loss reconciliation.
    const buffer = fixtureResume;
    const filePath = `${root}/resume.txt`;
    await writeFile(filePath, buffer);
    const application: TaskContract = {
      ...task,
      kind: "apply_job",
      forbidSubmission: false,
      application: {
        jobUrl: origin,
        jobId: "job-1",
        submitLabel: "Apply",
        formSelector: "#resume",
        receiptSelector: "#receipt",
        jobAttribute: "data-job",
        referenceAttribute: "data-reference",
      },
      attachments: [
        {
          id: "resume",
          field: "file",
          path: filePath,
          name: "resume.txt",
          sha256: createHash("sha256").update(buffer).digest("hex"),
          mimeType: "text/plain",
          acceptedSelector: "#accepted",
        },
      ],
    };
    await start(application);
    await act({ type: "navigate", url: origin });
    await observe();
    await act({ type: "form_plan", fields });
    for (let i = 0; i < 22; i += 8)
      assert.equal(
        JSON.parse(
          (await act({ type: "fill_section", fields: fields.slice(i, i + 8).map((f) => f.field) })).result,
        ).complete,
        true,
      );
    const currentPage = pages.pages.get(e.session.id);
    assert.ok(currentPage);
    await currentPage.page.locator("#resume").evaluate((el) => el.setAttribute("data-job", "other-job"));
    const wrongJobTarget = (await observe()).elements.find((f) => f.control?.key === "file")?.target;
    assert.ok(wrongJobTarget);
    assert.match(
      (await act({ type: "upload_file", target: wrongJobTarget, fileId: "resume" })).result,
      /application_job_mismatch/,
    );
    await currentPage.page.locator("#resume").evaluate((el) => el.setAttribute("data-job", "job-1"));
    const fileTarget = (await observe()).elements.find((f) => f.control?.key === "file")?.target;
    assert.ok(fileTarget);
    assert.equal((await act({ type: "upload_file", target: fileTarget, fileId: "invented" })).isError, true);
    await writeFile(filePath, "changed after authorization");
    const changedFile = await act({ type: "upload_file", target: fileTarget, fileId: "resume" });
    assert.match(changedFile.result, /attachment_hash_changed/);
    await rm(filePath);
    assert.match(
      (await act({ type: "upload_file", target: fileTarget, fileId: "resume" })).result,
      /authorized_attachment_unavailable/,
    );
    await writeFile(filePath, buffer);
    crash = "upload";
    await post(
      "/action",
      {
        ...base(),
        toolCallId: "upload-lost-receipt",
        action: { type: "upload_file", target: fileTarget, fileId: "resume" },
      },
      500,
    );
    assert.ok(crashed);
    const uploadActionId = crashed.id;
    e = await post<Execution>("/recover", base());
    assert.equal(e.run.status, "running");
    const upload = await post<ToolReceipt>("/resume-action", { ...base(), actionId: uploadActionId });
    assert.equal(upload.isError, false, upload.result);
    assert.equal(uploads, 1, "accepted upload is reconciled without sending bytes twice");
    const ready = await observe();
    assert.equal(ready.formState?.stage, "ready_to_submit");
    const submitTarget = ready.elements.find((f) => f.role === "button" && f.name === "Apply")?.target;
    assert.ok(submitTarget);
    const rawSubmit = await act({ type: "click", target: submitTarget });
    assert.match(rawSubmit.result, /use_submit_application/);
    assert.equal(submissions, 0);
    const applicationPage = pages.pages.get(e.session.id);
    assert.ok(applicationPage);
    await applicationPage.page.locator("#receipt").evaluate((el) => {
      el.removeAttribute("hidden");
      el.setAttribute("data-job", "job-1");
      el.setAttribute("data-reference", "old-receipt");
    });
    const oldReceipt = await act({ type: "submit_application", target: submitTarget });
    assert.match(oldReceipt.result, /receipt_already_present/);
    assert.notEqual((await observe()).formState?.stage, "submitted");
    await applicationPage.page.locator("#receipt").evaluate((el) => el.setAttribute("hidden", ""));
    const freshSubmitTarget = (await observe()).elements.find(
      (f) => f.role === "button" && f.name === "Apply",
    )?.target;
    assert.ok(freshSubmitTarget);
    const submit = await act({ type: "submit_application", target: freshSubmitTarget });
    assert.equal(submit.state, "waiting", submit.result);
    const view = await runtime.view(e.run.conversationId);
    const approval = view.approvals.find((a) => a.status === "pending");
    assert.ok(approval);
    await runtime.permissions.decide(
      approval.id,
      meta(view.conversation.version),
      approval.digest,
      "approved",
    );
    const resumedExecution = await runtime.start(e.run.id);
    assert.ok(resumedExecution);
    e = resumedExecution;
    crash = "submission";
    await post("/resume-action", { ...base(), actionId: submit.actionId }, 500);
    assert.equal(submissions, 1);
    e = await post<Execution>("/recover", base());
    assert.equal(e.run.status, "running");
    const receipt = await post<ToolReceipt>("/resume-action", { ...base(), actionId: submit.actionId });
    assert.equal(receipt.isError, false);
    assert.equal((await observe()).formState?.stage, "submitted");
    await applicationPage.page
      .locator("#receipt")
      .evaluate((el) => el.setAttribute("data-job", "another-job"));
    assert.equal(JSON.parse((await act({ type: "verify_application" })).result).complete, false);
    await applicationPage.page.locator("#receipt").evaluate((el) => el.setAttribute("data-job", "job-1"));
    const duplicate = await act({ type: "submit_application", target: submitTarget });
    assert.match(duplicate.result, /already_dispatched/);
    assert.equal(submissions, 1);
    await finish();
    assert.equal((await runtime.getExecution(e.run.id)).run.status, "completed");
    const sameProfile = e.session.profileId;
    await start(application, sameProfile);
    await act({ type: "navigate", url: origin });
    const againTarget = (await observe()).elements.find(
      (f) => f.role === "button" && f.name === "Apply",
    )?.target;
    assert.ok(againTarget);
    assert.match(
      (await act({ type: "submit_application", target: againTarget })).result,
      /already_dispatched/,
    );
    assert.equal(submissions, 1, "same profile and job cannot be re-submitted in a new run");
    await act({ type: "form_plan", fields });
    await pages.pages.get(e.session.id)?.page.goto("about:blank");
    const away = await observe();
    assert.equal(
      away.formState?.stage,
      "filling",
      "navigation away invalidates form evidence without breaking observation",
    );
    assert.equal(away.formState?.attachments[0]?.accepted, false);
    await stop();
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
