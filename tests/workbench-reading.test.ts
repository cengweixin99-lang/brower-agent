import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { WorkspacePages } from "../apps/browser-worker/src/workbench/pages.ts";
import { gatewayServer } from "../apps/browser-worker/src/workbench/server.ts";
import { createMockPiModel } from "../packages/agent/src/pi/testing.ts";
import { runWorkbenchPi } from "../packages/agent/src/pi/workbench.ts";
import {
  type ArticleChunk,
  type BrowserAction,
  readableArticleLength,
  readingProgress,
  requiredArticles,
  type ToolReceipt,
} from "../packages/contracts/src/workbench/index.ts";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";
import { autoConversationTitle, Runtime } from "../packages/runtime/src/application/runtime.ts";

test("read recovery and durable completion require full distinct article coverage", {
  timeout: 90000,
}, async () => {
  assert.ok(process.env.DATABASE_URL);
  const schema = `wb_read_${randomUUID().replaceAll("-", "")}`;
  const store = new WorkbenchStore(process.env.DATABASE_URL, schema);
  await store.initialize();
  const runtime = new Runtime(store, randomUUID(), randomUUID);
  let attempts = 0;
  const site = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/challenge")
      return res.end(
        `<title>请进行安全验证(Security Verification)</title><body>${"Please complete Security Verification ".repeat(20)}</body>`,
      );
    if (req.url === "/hidden-helper" || req.url === "/visible-helper")
      return res.end(`<title>Public documentation</title><article>${"Visible public documentation. ".repeat(300)}</article>
        <div style="visibility:${req.url === "/hidden-helper" ? "hidden" : "visible"}"><iframe title="reCAPTCHA" src="/captcha-helper"></iframe></div>`);
    if (req.url === "/empty" || (req.url === "/one" && ++attempts === 1))
      return res.end("<html><body></body></html>");
    if (req.url === "/short-zh")
      return res.end(
        `<meta charset="utf-8"><title>季度可靠性核查简报</title><main><h1>季度可靠性核查报告</h1><p>报告编号：CODE-FLAKY-918，核心指标可用性 99.94%，平均恢复时间 1.8 秒，告警归零。</p></main>`,
      );
    if (req.url === "/err-stub")
      return res.end(`<meta charset="utf-8"><title>503 临时不可用</title><h1>服务暂时不可用，请重试</h1>`);
    if (req.url === "/vitepress-sponsor")
      return res.end(
        `<meta charset="utf-8"><title>Shared Options | Vite</title><aside><article class="vp-sponsor-grid-box"><svg width="40" height="20"></svg></article></aside><main class="main"><h1>Shared Options</h1><p>${"Documentation body text for Vite shared options. ".repeat(20)}</p></main>`,
      );
    res.end(
      "<article><h1>Article</h1>" +
        (req.url === "/two" ? "Second article. ".repeat(700) : "First article. ".repeat(30)) +
        "</article>",
    );
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  const address = site.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const root = await mkdtemp(`${process.cwd()}/.data/read-test-`);
  const pages = new WorkspacePages(root, [origin]);
  const token = randomUUID();
  const server = gatewayServer(runtime, pages, token);
  const meta = (expectedVersion = 0) => ({ commandId: randomUUID(), expectedVersion });
  try {
    const gateway = await server.listen({ host: "127.0.0.1", port: 0 });
    const profile = await runtime.createProfile(meta(), "reading");
    const conv = await runtime.createConversation(meta(), profile, "reading");
    const view = await runtime.view(conv);
    const id = await runtime.message(conv, meta(view.conversation.version), "搜索资料，读完两篇正文后总结");
    const e = await runtime.start(id);
    assert.ok(e);
    const post = async <T>(path: string, body: object): Promise<T> => {
      const response = await fetch(gateway + path, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json() as Promise<T>;
    };
    await post("/acquire", { runId: id, epoch: e.run.epoch });
    const act = (action: BrowserAction) =>
      post<ToolReceipt>("/action", { runId: id, epoch: e.run.epoch, toolCallId: randomUUID(), action });
    const empty = await act({ type: "read_page", url: `${origin}/empty`, offset: 0 });
    assert.equal(empty.state, "done");
    assert.equal(empty.isError, true);
    assert.equal((await runtime.getExecution(id)).run.status, "running");
    const challenge = await act({ type: "read_page", url: `${origin}/challenge`, offset: 0 });
    assert.equal(challenge.isError, true);
    assert.deepEqual(await runtime.reading(id), []);
    const visibleHelper = await act({ type: "read_page", url: `${origin}/visible-helper`, offset: 0 });
    assert.equal(visibleHelper.isError, true, "visible verification UI remains blocked");
    const one = await act({ type: "read_page", url: `${origin}/one`, offset: 0 });
    assert.equal(one.isError, false, one.result);
    assert.equal(attempts, 2);
    assert.ok(await runtime.checkReading(id, `${origin}/one ${origin}/two`));
    const two = JSON.parse(
      (await act({ type: "read_page", url: `${origin}/two`, offset: 0 })).result,
    ) as ArticleChunk;
    assert.ok(two.nextOffset);
    assert.ok(await runtime.checkReading(id, `${origin}/one ${origin}/two`));
    // Reading only a tail cannot bridge the missing interval or a changed version.
    const actions = (await runtime.view(conv)).actions;
    const ranges = readingProgress(actions);
    assert.equal(ranges.filter((r) => r.complete).length, 1);
    const changed = await act({ type: "read_page", offset: two.nextOffset, hash: "0".repeat(64) });
    assert.equal(changed.isError, true);
    const rest = await act({ type: "read_page", offset: two.nextOffset });
    assert.equal(rest.isError, false);
    assert.equal(await runtime.checkReading(id, `${origin}/one ${origin}/two`), null);
    assert.ok(await runtime.checkReading(id, `${origin}/one`));
    await runtime.finish(id, e.run.epoch, "completed", `${origin}/one ${origin}/two`, null, async () => {});
    assert.equal((await runtime.getExecution(id)).run.status, "completed");

    const current = await runtime.view(conv);
    const unverified = await runtime.message(conv, meta(current.conversation.version), "读完两篇正文");
    const next = await runtime.start(unverified);
    assert.ok(next);
    const interrupted = await runtime.prepareAction(unverified, next.run.epoch, randomUUID(), {
      type: "read_page",
      offset: 0,
    });
    await runtime.permissions.admit(
      interrupted.id,
      {
        url: `${origin}/two`,
        profileId: profile,
        documentId: "read",
        fingerprint: "read",
        label: "read",
        preview: "",
      },
      { level: "L0", decision: "allow", reason: "read" },
      async () => {},
    );
    await runtime.dispatch(interrupted.id);
    const recovered = await runtime.recovery.retry(unverified, next.run.epoch, true, async () => {});
    assert.ok(recovered);
    assert.equal((await runtime.permissions.receipt(interrupted.id)).state, "done");
    assert.equal((await runtime.getExecution(unverified)).run.status, "running");
    await runtime.finish(unverified, recovered.run.epoch, "completed", "已经读完两篇", null, async () => {});
    assert.equal((await runtime.getExecution(unverified)).run.status, "suspended");
    assert.equal(requiredArticles("搜索资料，选三篇阅读正文"), 3);
    // Hidden helpers cannot invalidate an otherwise visible document or its cursor.
    const currentView = await runtime.view(conv);
    await runtime.stop(unverified, meta(currentView.conversation.version));
    await runtime.reconcileControls(async () => {});
    const helperRun = await runtime.message(
      conv,
      meta((await runtime.view(conv)).conversation.version),
      "读取公开正文",
    );
    const helperExecution = await runtime.start(helperRun);
    assert.ok(helperExecution);
    await post("/acquire", { runId: helperRun, epoch: helperExecution.run.epoch });
    const helperRead = (action: BrowserAction) =>
      post<ToolReceipt>("/action", {
        runId: helperRun,
        epoch: helperExecution.run.epoch,
        toolCallId: randomUUID(),
        action,
      });
    const first = await helperRead({ type: "read_page", url: `${origin}/hidden-helper`, offset: 0 });
    assert.equal(first.isError, false);
    const chunk = JSON.parse(first.result) as ArticleChunk;
    assert.ok(chunk.nextOffset);
    const remaining = await helperRead({ type: "read_page", offset: chunk.nextOffset });
    assert.equal(remaining.isError, false);
    assert.equal((await runtime.reading(helperRun))[0]?.complete, true);

    const errStub = await helperRead({ type: "read_page", url: `${origin}/err-stub`, offset: 0 });
    assert.equal(errStub.isError, true, "short 503 error stub stays rejected");
    const shortZh = await helperRead({ type: "read_page", url: `${origin}/short-zh`, offset: 0 });
    assert.equal(shortZh.isError, false, shortZh.result);
    assert.ok((await runtime.reading(helperRun)).some((r) => r.url === `${origin}/short-zh` && r.complete));

    const vitepress = await helperRead({
      type: "read_page",
      url: `${origin}/vitepress-sponsor`,
      offset: 0,
    });
    assert.equal(vitepress.isError, false, vitepress.result);
    assert.match(vitepress.result, /Shared Options/);

    // When this conversation holds the active lease, a new queued conversation surfaces blockingConversation.
    const otherProfile = await runtime.createProfile(meta(), "other");
    const otherConv = await runtime.createConversation(meta(), otherProfile, "对话 2");
    await runtime.message(
      otherConv,
      meta((await runtime.view(otherConv)).conversation.version),
      `打开 ${origin}/short-zh 并阅读简报`,
    );
    const otherView = await runtime.view(otherConv);
    assert.equal(otherView.conversation.title, "阅读简报");
    assert.equal(otherView.blockingConversation?.id, conv);
    assert.equal(otherView.blockingConversation?.state, "agent");

    // Rename works on non-archived conversations; archiving refuses while a run is active.
    await runtime.renameConversation(otherConv, meta(otherView.conversation.version), "自定义简报标题");
    const renamed = await runtime.view(otherConv);
    assert.equal(renamed.conversation.title, "自定义简报标题");
    await assert.rejects(
      runtime.archiveConversation(otherConv, meta(renamed.conversation.version), true),
      /active_run_cannot_archive/,
    );
    const otherRun = renamed.runs.at(-1);
    assert.ok(otherRun);
    await runtime.stop(otherRun.id, meta(renamed.conversation.version));
    await runtime.reconcileControls(async () => {});
    const stoppedOther = await runtime.view(otherConv);
    await runtime.archiveConversation(otherConv, meta(stoppedOther.conversation.version), true);
    assert.equal((await runtime.view(otherConv)).conversation.archived, true);
  } finally {
    await server.close();
    await pages.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("repeated premature finish calls keep executing until durable reading check passes", async () => {
  let requests = 0;
  let read = false;
  const model = createMockPiModel(() => {
    requests++;
    if (requests === 3) return { tool: "browser_action", args: { action: { type: "read_page" } } };
    return { tool: "finish_task", args: { summary: "Verified summary" } };
  });
  const result = await runWorkbenchPi(
    model,
    {
      calls: {
        reserve: async () => randomUUID(),
        dispatch: async () => {},
        settle: async () => {},
        cancel: async () => {},
      },
      observe: async () => ({
        id: "o",
        url: "https://example.com/article",
        title: "Article",
        text: "Observed",
        elements: [],
      }),
      checkReading: async () => (read ? null : "Reading incomplete: continue reading."),
      act: async () => {
        read = true;
        return { state: "done", result: "delivered", actionId: randomUUID(), isError: false };
      },
      checkpoint: async () => {},
      handoff: async () => assert.fail("unexpected handoff"),
      requestInput: async () => assert.fail("unexpected clarification"),
      plan: async () => {
        throw new Error("unexpected plan");
      },
    },
    "读完两篇正文后总结",
    [],
    new AbortController().signal,
    { instructions: [], actions: [] },
  );
  assert.equal(requests, 4);
  assert.equal(result, "Verified summary");
});

test("article coverage cannot bridge gaps, combine versions or count one URL twice", () => {
  const chunk = (offset: number, end: number, hash: string) => ({
    request: { type: "read_page" as const, offset },
    outcome: "succeeded" as const,
    result: JSON.stringify({
      kind: "article_chunk",
      url: "https://example.com/a",
      title: "A",
      hash,
      offset,
      end,
      total: 600,
      text: "x".repeat(end - offset),
      nextOffset: end === 600 ? null : end,
    }),
  });
  assert.equal(readingProgress([chunk(0, 200, "a"), chunk(400, 600, "a")])[0]?.covered, 200);
  assert.ok(readingProgress([chunk(0, 200, "a"), chunk(200, 600, "b")]).every((d) => !d.complete));
  assert.equal(readingProgress([chunk(0, 600, "a"), chunk(0, 600, "a")]).length, 1);

  const shortText =
    "季度可靠性核查报告：报告编号 CODE-FLAKY-918，可用性 99.94%，平均恢复时间 1.8 秒，告警归零。";
  assert.ok(readableArticleLength(shortText) >= 100);
  assert.equal(
    readingProgress([
      {
        request: { type: "read_page", offset: 0 },
        outcome: "succeeded",
        result: JSON.stringify({
          kind: "article_chunk",
          url: "https://example.com/short-zh",
          title: "季度简报",
          hash: "c",
          offset: 0,
          end: shortText.length,
          total: shortText.length,
          text: shortText,
          nextOffset: null,
        }),
      },
    ])[0]?.complete,
    true,
  );
  assert.equal(
    autoConversationTitle("打开 http://127.0.0.1:53073/trial-3/index，查阅方案 A 和方案 B。"),
    "查阅方案 A 和方案 B。",
  );
  assert.equal(
    autoConversationTitle("打开 https://example.com/report 并完整阅读季度可靠性核查报告"),
    "完整阅读季度可靠性核查报告",
  );
  assert.equal(autoConversationTitle("https://docs.nodejs.org/api/fs.html"), "docs.nodejs.org");
});
