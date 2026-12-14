import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { ConversationView } from "../../contracts/src/workbench/index.ts";
import { chromium } from "../src/workbench.ts";

// pnpm test:ui creates and tears down an isolated mock-only desktop.
test("R5 desktop UI: round evidence survives UI refresh and another Run on the same native page", {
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
  try {
    const ui = browser
      .contexts()
      .flatMap((c) => c.pages())
      .find((p) => p.url().startsWith(uiOrigin));
    assert.ok(ui);
    await ui.reload();
    const errors: string[] = [];
    ui.on("pageerror", (e) => errors.push(e.message));
    await ui.getByRole("button", { name: "打开设置", exact: true }).click();
    await ui.getByRole("button", { name: /浏览器身份/ }).click();
    await ui.getByRole("button", { name: "新增独立身份", exact: true }).click();
    await ui.getByRole("button", { name: "关闭设置", exact: true }).click();
    const previousUrl = ui.url();
    await ui.getByRole("button", { name: "新对话", exact: true }).click();
    await ui.waitForURL((url) => url.href !== previousUrl);
    await ui.waitForFunction(
      () =>
        document.querySelector(".workbench-chat")?.getAttribute("data-conversation-id") ===
        location.hash.slice(1),
    );
    const id = new URL(ui.url()).hash.slice(1);
    const view = async () =>
      (await (await fetch(`${apiOrigin}/conversations/${id}`)).json()) as ConversationView;
    let thread = "";
    for (let round = 0; round < 2; round++) {
      const accepted = ui.waitForResponse(
        (r) => r.url().endsWith("/messages") && r.status() === 200 && r.request().method() === "POST",
      );
      await ui.getByRole("textbox", { name: "发送需求", exact: true }).fill("三轮聊天");
      await ui.getByRole("button", { name: "发送", exact: true }).click();
      const run = (await (await accepted).json()) as { id: string };
      const card = ui.locator(`[data-progress-run="${run.id}"]`);
      await card.getByText("已核实 3/3 轮", { exact: true }).waitFor({ timeout: 45000 });
      await ui.waitForFunction(
        () =>
          document.querySelector(".workbench-chat header span")?.getAttribute("data-status") === "completed",
      );
      const state = await view();
      const costs = state.costs.find((c) => c.runId === run.id);
      assert.ok(costs && costs.settledMicros > 0 && costs.unknownMicros === 0);
      await ui.locator(`[data-cost-run="${run.id}"] summary`).click();
      await ui
        .locator(`[data-cost-run="${run.id}"]`)
        .getByText(/本轮剩余额度/)
        .waitFor();
      assert.equal(costs.currency, "TEST");
      const progress = state.progress.find((p) => p.runId === run.id);
      assert.equal(progress?.turns.filter((t) => t.status === "verified").length, 3);
      const candidates = await Promise.all(
        browser
          .contexts()
          .flatMap((c) => c.pages())
          .filter((p) => p.url() === state.browser.url)
          .map(async (page) => ({
            page,
            thread: await page.locator("main").getAttribute("data-chat-thread"),
          })),
      );
      const match = candidates.find((c) => progress?.thread === `${state.browser.url}#${c.thread}`);
      assert.ok(match, "select this conversation's native page, not another tab at the same URL");
      const { page, thread: current } = match;
      assert.ok(current);
      if (round === 0) thread = current;
      else assert.equal(current, thread, "later Run keeps original page and chat");
      assert.equal(await page.locator('[data-message-author-role="user"]').count(), 1 + (round + 1) * 3);
      await ui.reload();
      await ui
        .locator(`[data-progress-run="${run.id}"]`)
        .getByText("已核实 3/3 轮", { exact: true })
        .waitFor();
      assert.equal(await page.locator("main").getAttribute("data-chat-thread"), thread);
      await ui.locator(`[data-cost-run="${run.id}"] summary`).waitFor();
      assert.deepEqual(
        (await view()).costs.find((c) => c.runId === run.id),
        costs,
      );
    }
    await ui.screenshot({ path: `${process.env.PBA_TEST_UI_DATA}/progress-ui.png` });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
