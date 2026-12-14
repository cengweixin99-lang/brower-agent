import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DesktopBridge, DesktopState } from "../../../apps/desktop/src/protocol.ts";
import { chromium } from "../src/workbench.ts";

declare global {
  interface Window {
    desktopBrowser?: DesktopBridge;
  }
}
// pnpm test:ui creates an isolated mock desktop, never the user's regular Profile.
test("R1/R2/R3 desktop UI: independent tabs, steering, pause and human edits with fresh resume", {
  timeout: 90000,
}, async () => {
  if (process.env.PBA_ALLOW_MODEL_CALLS !== "false" || !process.env.PBA_TEST_UI_DATA)
    throw new Error("Run through pnpm test:ui with an isolated mock stack");
  const uiOrigin = `http://127.0.0.1:${process.env.PBA_WORKBENCH_WEB_PORT}`;
  const apiOrigin = `http://127.0.0.1:${process.env.PBA_WORKBENCH_API_PORT}`;
  const health = (await (await fetch(`${apiOrigin}/healthz`)).json()) as { mode: string };
  assert.equal(health.mode, "mock");
  const bridge = JSON.parse(
    await readFile(`${process.env.PBA_TEST_UI_DATA}/.data/desktop-bridge.json`, "utf8"),
  ) as { cdpUrl: string };
  const browser = await chromium.connectOverCDP(bridge.cdpUrl);
  const ui = browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => p.url().startsWith(uiOrigin));
  let failed = true;
  try {
    assert.ok(ui);
    const waitNative = async (ready: (state: DesktopState) => boolean) => {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const state = await ui.evaluate(() => window.desktopBrowser?.state());
        if (state && ready(state)) return state;
        await delay(50);
      }
      throw new Error("Native browser state did not settle");
    };
    const existingPages = new Set(browser.contexts().flatMap((c) => c.pages()));
    const errors: string[] = [];
    ui.on("pageerror", (error) => errors.push(error.message));
    const createIsolatedProfile = async () => {
      await ui.getByRole("button", { name: "打开设置", exact: true }).click();
      await ui.getByRole("button", { name: /浏览器身份/ }).click();
      await ui.getByRole("button", { name: "新增独立身份", exact: true }).click();
      await ui.getByRole("button", { name: "关闭设置", exact: true }).click();
    };
    const previousUrl = ui.url();
    await createIsolatedProfile();
    await ui.getByRole("button", { name: "新对话", exact: true }).click();
    await ui.waitForURL((url) => url.href !== previousUrl);
    await ui.waitForFunction(
      () =>
        document.querySelector(".workbench-chat")?.getAttribute("data-conversation-id") ===
        location.hash.slice(1),
    );
    await ui.getByRole("textbox", { name: "发送需求", exact: true }).waitFor();
    const firstHash = new URL(ui.url()).hash;
    const send = async (text: string, expected: string) => {
      await ui.waitForFunction(
        () =>
          document.querySelector(".workbench-chat")?.getAttribute("data-conversation-id") ===
          location.hash.slice(1),
      );
      const accepted = ui.waitForResponse(
        (response) =>
          response.url().includes("/messages") &&
          response.request().method() === "POST" &&
          response.status() === 200,
      );
      await ui.getByRole("textbox", { name: "发送需求", exact: true }).fill(text);
      await ui.getByRole("button", { name: "发送", exact: true }).click();
      const response = await accepted;
      assert.equal(response.status(), 200);
      const { id } = (await response.json()) as { id: string };
      await ui.locator(`article[data-role="assistant"][data-run-id="${id}"]`).waitFor();
      await ui.waitForFunction(
        () =>
          document.querySelector(".workbench-chat header span")?.getAttribute("data-status") === "completed",
      );
      assert.match(
        (await ui.locator('article[data-role="assistant"]').last().textContent()) ?? "",
        new RegExp(expected),
      );
    };
    await send("模拟登录，填写草稿 UI-Alpha", "UI-Alpha");
    const firstName = (await ui.locator(".workbench-chat header strong").textContent()) ?? "";
    const stateA = await ui.evaluate(() => window.desktopBrowser?.state());
    assert.ok(stateA);
    assert.equal(stateA.tabs.length, 1);
    const pageA = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => !existingPages.has(p) && p.url().endsWith("/login"));
    assert.ok(pageA);
    const instance = await pageA.locator("#instance").textContent();
    await ui.getByRole("button", { name: "新对话", exact: true }).click();
    await ui.waitForURL((url) => url.hash !== firstHash);
    await ui.getByRole("textbox", { name: "发送需求", exact: true }).waitFor();
    await send("填写草稿 UI-Beta", "UI-Beta");
    const secondName = (await ui.locator(".workbench-chat header strong").textContent()) ?? "";
    assert.match(
      (await ui.locator('article[data-role="assistant"]').last().textContent()) ?? "",
      /登录态有效/,
    );
    const stateB = await ui.evaluate(() => window.desktopBrowser?.state());
    assert.ok(stateB);
    assert.equal(stateB.tabs.length, 1);
    assert.notEqual(stateA.activeId, stateB.activeId);
    await ui.getByRole("button", { name: firstName, exact: true }).click();
    await waitNative((s) => s.activeId === stateA.activeId);
    assert.equal(await pageA.getByRole("textbox", { name: "草稿", exact: true }).inputValue(), "UI-Alpha");
    assert.equal(await pageA.locator("#instance").textContent(), instance);
    await ui.reload();
    await ui.getByRole("textbox", { name: "发送需求", exact: true }).waitFor();
    await send("读取草稿", "UI-Alpha");
    assert.equal(
      await pageA.locator("#instance").textContent(),
      instance,
      "UI refresh never reloads the browser page",
    );
    await ui.getByRole("button", { name: secondName, exact: true }).click();
    await waitNative((s) => s.activeId === stateB.activeId);
    await send("读取草稿", "UI-Beta");
    // Force a real server version conflict, then retry unchanged text. It must
    // not remain stuck retrying the rejected command's stale expectedVersion.
    let rejectedCommand = "";
    await ui.route(
      "**/workbench-api/conversations/*/messages",
      async (route) => {
        const body = route.request().postDataJSON() as {
          commandId: string;
          expectedVersion: number;
          text: string;
        };
        rejectedCommand = body.commandId;
        await route.continue({ postData: JSON.stringify({ ...body, expectedVersion: 0 }) });
      },
      { times: 1 },
    );
    const rejected = ui.waitForResponse((r) => r.url().endsWith("/messages") && r.status() === 409);
    const retried = ui.waitForRequest(
      (request) =>
        request.url().endsWith("/messages") &&
        request.method() === "POST" &&
        rejectedCommand !== "" &&
        (request.postDataJSON() as { commandId: string }).commandId === rejectedCommand,
    );
    await send("读取草稿", "UI-Beta");
    await rejected;
    assert.equal(((await retried).postDataJSON() as { commandId: string }).commandId, rejectedCommand);
    await ui.getByRole("button", { name: firstName, exact: true }).click();
    await ui.waitForFunction(
      (id) => document.querySelector(".workbench-chat")?.getAttribute("data-conversation-id") === id,
      firstHash.slice(1),
    );
    const submit = async (text: string) => {
      const accepted = ui.waitForResponse(
        (r) => r.url().endsWith("/messages") && r.request().method() === "POST" && r.status() === 200,
      );
      await ui.getByRole("textbox", { name: "发送需求", exact: true }).fill(text);
      await ui.getByRole("button", { name: "发送", exact: true }).click();
      const response = await accepted;
      assert.equal(response.status(), 200);
      return ((await response.json()) as { id: string }).id;
    };
    const held = await submit("保持运行");
    await waitNative((s) => s.controlMode === "agent");
    await ui.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[aria-label="Browser address"]')?.disabled,
    );
    assert.equal(
      await ui.evaluate(() =>
        window.desktopBrowser?.command({ type: "reload" }).then(
          () => false,
          () => true,
        ),
      ),
      true,
    );
    const shieldPage = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().startsWith("data:text/html"));
    assert.ok(shieldPage, "Electron input shield view is attached");
    // Clicking directly on the browser pane automatically hands off control to the human.
    await shieldPage.mouse.click(40, 40);
    await waitNative((s) => s.controlMode === "human" && s.humanControlled);
    await ui.getByRole("button", { name: "继续执行", exact: true }).waitFor();
    await ui.reload();
    await ui.getByRole("button", { name: "继续执行", exact: true }).waitFor();
    await ui.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[aria-label="Browser address"]')?.disabled === false,
    );
    assert.equal(await pageA.locator("#instance").textContent(), instance);
    // Test-driver simulates the human only after the gateway confirms handoff.
    await pageA.getByRole("textbox", { name: "草稿", exact: true }).fill("Human edited Alpha");
    // Sending a message while in handoff mode automatically returns control and resumes.
    assert.equal(await submit("读取草稿"), held);
    await ui.locator(`article[data-role="assistant"][data-run-id="${held}"]`).waitFor();
    assert.match(
      (await ui.locator(`article[data-role="assistant"][data-run-id="${held}"]`).textContent()) ?? "",
      /Human edited Alpha.*登录态有效/,
    );
    assert.equal(await pageA.locator("#instance").textContent(), instance);
    const steering = await submit("保持运行");
    await waitNative((s) => s.controlMode === "agent");
    assert.equal(await submit("填写草稿 UI-Steered"), steering);
    await ui.locator(`article[data-role="assistant"][data-run-id="${steering}"]`).waitFor();
    assert.equal(await pageA.getByRole("textbox", { name: "草稿", exact: true }).inputValue(), "UI-Steered");
    await ui.getByRole("button", { name: secondName, exact: true }).click();
    await waitNative((s) => s.activeId === stateB.activeId);
    await send("读取草稿", "UI-Beta");
    const beforeLoginPages = new Set(browser.contexts().flatMap((c) => c.pages()));
    const beforeLoginUrl = ui.url();
    await createIsolatedProfile();
    await ui.getByRole("button", { name: "新对话", exact: true }).click();
    await ui.waitForURL((url) => url.href !== beforeLoginUrl);
    await ui.waitForFunction(
      () =>
        document.querySelector(".workbench-chat")?.getAttribute("data-conversation-id") ===
        location.hash.slice(1),
    );
    const loginRun = await submit("模拟人工登录");
    await waitNative((s) => s.controlMode === "human");
    const loginPage = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find(
        (p) =>
          !beforeLoginPages.has(p) && p.url().startsWith(`http://127.0.0.1:${process.env.PBA_MOCK_PORT}/`),
      );
    assert.ok(loginPage);
    await loginPage.getByRole("link", { name: "模拟登录", exact: true }).click();
    await loginPage.waitForURL("**/login");
    await delay(600);
    assert.equal(
      (await ui.evaluate(() => window.desktopBrowser?.state()))?.controlMode,
      "human",
      "login itself never implicitly returns control",
    );
    await ui.getByRole("button", { name: "继续执行", exact: true }).click();
    await ui.waitForFunction(
      () =>
        document.querySelector(".workbench-chat header span")?.getAttribute("data-status") === "completed",
    );
    assert.match(
      (await ui.locator(`article[data-role="assistant"][data-run-id="${loginRun}"]`).last().textContent()) ??
        "",
      /登录态有效/,
    );
    const approvedRun = await submit("权限测试 发布内容");
    await ui.getByRole("button", { name: "批准原动作", exact: true }).waitFor();
    await waitNative((s) => s.controlMode === "paused");
    const approvalId = await ui.locator("[data-approval]").getAttribute("data-approval");
    await ui.reload();
    await ui.getByRole("button", { name: "批准原动作", exact: true }).waitFor();
    assert.equal(await ui.locator("[data-approval]").getAttribute("data-approval"), approvalId);
    assert.match((await ui.locator("[data-approval]").textContent()) ?? "", /本地模拟内容/);
    await ui.getByRole("button", { name: "批准原动作", exact: true }).click();
    await ui.locator(`article[data-role="assistant"][data-run-id="${approvedRun}"]`).waitFor();
    assert.match(
      (await ui.locator(`article[data-role="assistant"][data-run-id="${approvedRun}"]`).textContent()) ?? "",
      /click_delivered/,
    );
    await waitNative((s) => s.controlMode === "idle");
    const deniedRun = await submit("权限测试 删除数据");
    await ui.getByRole("button", { name: "拒绝操作", exact: true }).click();
    await ui.locator(`article[data-role="assistant"][data-run-id="${deniedRun}"]`).waitFor();
    assert.match(
      (await ui.locator(`article[data-role="assistant"][data-run-id="${deniedRun}"]`).textContent()) ?? "",
      /authorization_denied/,
    );
    const unknownRun = await submit("权限测试 未知回执");
    await ui.getByRole("button", { name: "批准原动作", exact: true }).click();
    await ui.getByRole("textbox", { name: "核实依据", exact: true }).waitFor();
    await waitNative((s) => s.controlMode === "quarantined");
    assert.equal(await ui.getByRole("button", { name: "继续执行", exact: true }).count(), 0);
    await ui.getByRole("button", { name: "接管网页", exact: true }).click();
    await waitNative((s) => s.controlMode === "human");
    assert.ok(loginPage.url().endsWith("/permissions"), "same native page remains available for inspection");
    await ui
      .getByRole("textbox", { name: "核实依据", exact: true })
      .fill("本地测试已核对提交记录，仅提交一次");
    await ui.getByRole("button", { name: "已发生", exact: true }).click();
    await ui.getByRole("button", { name: "继续执行", exact: true }).click();
    await ui.waitForFunction(
      () =>
        document.querySelector(".workbench-chat header span")?.getAttribute("data-status") === "completed",
    );
    assert.match(
      (await ui
        .locator(`article[data-role="assistant"][data-run-id="${unknownRun}"]`)
        .last()
        .textContent()) ?? "",
      /Human verified occurred/,
    );
    await waitNative((s) => s.controlMode === "idle");
    assert.ok(loginPage.url().endsWith("/permissions"));
    await ui.screenshot({
      path: `${process.env.PBA_TEST_UI_DATA}/ui.png`,
    });
    await pageA.screenshot({
      path: `${process.env.PBA_TEST_UI_DATA}/page-a.png`,
    });
    await delay(200);
    assert.deepEqual(errors, []);
    failed = false;
  } finally {
    if (failed && ui) {
      const stop = ui.getByRole("button", { name: "停止本轮", exact: true });
      if (await stop.count()) await stop.click().catch(() => {});
    }
    await browser.close();
  }
});
