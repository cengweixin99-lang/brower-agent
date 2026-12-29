import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ConversationView } from "../../contracts/src/workbench/index.ts";
import { chromium } from "../src/workbench.ts";

test("startup retries an unavailable API, reuses identities and preserves selection across reconnect", {
  timeout: 45000,
}, async () => {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const require = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
  const vite = spawn(
    process.execPath,
    [
      new URL("bin/vite.js", `file://${require.resolve("vite/package.json")}`).pathname,
      "--host",
      "127.0.0.1",
      "--port",
      String(address.port),
      "--strictPort",
    ],
    {
      cwd: new URL("../../../apps/web", import.meta.url),
      env: { ...process.env, PBA_ALLOW_MODEL_CALLS: "false", PBA_EXECUTION_MODE: "mock" },
      stdio: "ignore",
    },
  );
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      ready = await fetch(origin)
        .then((r) => r.ok)
        .catch(() => false);
      if (ready) break;
      if (vite.exitCode !== null) throw new Error("Fixture Vite exited");
      await delay(100);
    }
    assert.ok(ready);
    const page = await browser.newPage();
    let available = false;
    let profileReads = 0;
    let profileWrites = 0;
    let inputView: ConversationView | null = null;
    const answers: string[] = [];
    const created: { profileId: string }[] = [];
    const profiles = [
      { id: "identity-a", name: "已有登录身份" },
      { id: "identity-b", name: "工作身份" },
    ];
    await page.route("**/workbench-api/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname.replace("/workbench-api", "");
      if (path === "/profiles" && request.method() === "GET") profileReads++;
      if (!available) {
        await route.fulfill({ status: 503, body: "Starting up" });
        return;
      }
      let json: unknown;
      if (path === "/healthz") json = { mode: "mock", name: "模拟模型" };
      else if (path === "/workspaces/tree") {
        json = {
          defaultWorkspaceId: "w",
          workspaces: [
            {
              id: "w",
              name: "默认工作区",
              rootPath: "/tmp/default",
              createdAt: "2026-01-01T00:00:00.000Z",
              isDefault: true,
              conversations: [],
              defaultProfileId: "identity-a",
            },
          ],
        };
      } else if (path === "/scheduled-tasks") json = { tasks: [] };
      else if (path === "/profiles") {
        if (request.method() === "POST") profileWrites++;
        json = profiles;
      } else if (
        (path === "/conversations" || path === "/workspaces/w/conversations") &&
        request.method() === "POST"
      ) {
        created.push(request.postDataJSON() as { profileId: string });
        json = { id: "test-conversation" };
      } else if (path === "/conversations") json = [];
      else if (path === "/conversations/test-conversation" && inputView) json = inputView;
      else if (path === "/conversations/test-conversation/files") {
        json = {
          workspace: {
            id: "w",
            name: "默认工作区",
            rootPath: "/tmp/default",
            createdAt: "2026-01-01T00:00:00.000Z",
            isDefault: true,
          },
          conversationId: "test-conversation",
          sessionRootPath: "/tmp/default/sessions/test-conversation",
          files: [],
        };
      } else if (path === "/conversations/test-conversation/messages" && inputView) {
        answers.push((request.postDataJSON() as { text: string }).text);
        const run = inputView.runs[0];
        assert.ok(run);
        run.status = "queued";
        run.reason = null;
        inputView.conversation.version++;
        json = { id: run.id };
      } else json = { error: "fixture_view_not_needed" };
      await route.fulfill({
        status: path === "/conversations/test-conversation" && !inputView ? 404 : 200,
        json,
      });
    });
    await page.goto(origin);
    const createWorkspaceBtn = page.getByRole("button", { name: "新建工作区", exact: true });
    const createSessionBtn = page.getByRole("button", { name: "新建首个会话", exact: true });
    await page.getByRole("status").filter({ hasText: "自动重试" }).waitFor();
    assert.equal(await createWorkspaceBtn.isDisabled(), true);
    await page.getByRole("button", { name: "打开设置", exact: true }).click();
    await page.getByRole("button", { name: /浏览器身份/ }).click();
    await page.waitForFunction(
      () => document.querySelector('select[aria-label="Profile"]')?.children.length === 0,
    );
    const readsBefore = profileReads;
    available = true;
    await page.getByRole("option", { name: "已有登录身份" }).waitFor({ state: "attached" });
    assert.ok(profileReads > readsBefore, "automatic retry succeeds without page reload");
    const select = page.getByRole("combobox", { name: "Profile" });
    assert.equal(await select.inputValue(), "identity-a");
    await select.selectOption("identity-b");
    available = false;
    await page.getByRole("status").filter({ hasText: "自动重试" }).waitFor({ timeout: 10000 });
    assert.equal(
      await page.evaluate(
        () => document.querySelector<HTMLButtonElement>('button[aria-label="新建工作区"]')?.disabled,
      ),
      true,
    );
    assert.equal(await select.inputValue(), "identity-b", "offline does not clear chosen identity");
    available = true;
    await page.waitForFunction(
      () => !document.querySelector<HTMLSelectElement>('select[aria-label="Profile"]')?.disabled,
    );
    assert.equal(await select.inputValue(), "identity-b");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await createSessionBtn.click();
    await page.waitForURL("**/#test-conversation");
    assert.equal(created.length, 1);
    assert.equal(created[0]?.profileId, "identity-b");
    assert.equal(profileWrites, 0, "startup and reconnect never create a replacement identity");
    inputView = {
      conversation: {
        id: "test-conversation",
        workspaceId: "w",
        sessionId: "s",
        title: "填写备注",
        version: 3,
        nextMessage: 3,
        archived: false,
      },
      profile: { id: "identity-b", workspaceId: "w", name: "工作身份" },
      browser: {
        id: "s",
        workspaceId: "w",
        profileId: "identity-b",
        url: "about:blank",
        title: "form",
        state: "open",
        instanceId: null,
        recovery: "none",
        notice: null,
      },
      lease: {
        id: "s",
        workspaceId: "w",
        sessionId: "s",
        profileId: "identity-b",
        runId: null,
        state: "idle",
        epoch: 2,
      },
      runs: [
        {
          id: "r",
          workspaceId: "w",
          sessionId: "s",
          conversationId: "test-conversation",
          goal: "填写备注",
          status: "suspended",
          reason: "input",
          epoch: 1,
          summary: "",
          error: null,
          steps: 0,
          control: null,
          restoreCheckpoint: false,
        },
      ],
      messages: [
        {
          id: "m",
          workspaceId: "w",
          conversationId: "test-conversation",
          runId: "r",
          sequence: 2,
          role: "assistant",
          text: "备注需要填写什么内容？",
        },
      ],
      costs: [],
      actions: [],
      approvals: [],
      reconciliations: [],
      progress: [],
      allowedCommands: ["message", "handoff", "stop"],
    };
    await page.reload();
    await page.getByText("等待补充信息", { exact: true }).waitFor();
    await page.getByText("备注需要填写什么内容？", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "继续执行", exact: true }).count(), 0);
    await page.getByText(/不要发送密码、验证码或支付凭据/).waitFor();
    await page.getByRole("textbox", { name: "发送需求" }).fill("下周联系");
    await page.getByRole("button", { name: "补充并继续", exact: true }).click();
    await page.getByText("等待执行", { exact: true }).waitFor();
    assert.deepEqual(answers, ["下周联系"]);
    assert.equal(inputView.runs.length, 1);
  } finally {
    await browser.close();
    const exited = new Promise((resolve) => vite.once("exit", resolve));
    if (vite.exitCode === null) {
      vite.kill("SIGTERM");
      await exited;
    }
  }
});
