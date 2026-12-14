import assert from "node:assert/strict";
import { test } from "node:test";
import type { Execution } from "@pba/contracts/workbench";
import { chromium, WorkspacePage } from "../src/workbench.ts";

const execution = {
  run: { workspaceId: "workspace", id: "run", epoch: 1 },
  session: { id: "session" },
} as Execution;

test("verified fill follows the actual node, not its observation-local index", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  let dispatches = 0;
  const observe = async () =>
    (await workspace.observe(execution)).elements.filter((el) => el.role === "textbox");
  const fill = async () => {
    const field = (await observe())[0];
    assert.ok(field);
    await workspace.perform({ type: "fill", target: field.target, text: "nodejs 资料" }, async () => {
      dispatches++;
    });
  };
  try {
    await page.setContent('<button id="promotion">Close</button><input aria-label="Query">');
    await fill();
    const before = (await observe())[0];
    assert.ok(before);
    const stableKey = await workspace.observations.identity(before.target);
    assert.equal(before?.value, "nodejs 资料");
    await page.locator("#promotion").evaluate((node) => node.remove());
    const after = (await observe())[0];
    assert.notEqual(before?.target.elementId, after?.target.elementId);
    assert.ok(after);
    assert.equal(await workspace.observations.identity(after.target), stableKey);
    assert.equal(after?.value, "nodejs 资料");
    await page
      .locator("input")
      .evaluate((node) =>
        node.insertAdjacentHTML("beforebegin", '<input aria-label="Other" value="nodejs 资料">'),
      );
    const shifted = await observe();
    assert.equal(shifted[0]?.value, null);
    assert.equal(shifted[1]?.value, "nodejs 资料");
    await page
      .locator('input[aria-label="Query"]')
      .evaluate((node) => node.replaceWith(node.cloneNode(true)));
    const replaced = await observe();
    const query = replaced.find((field) => field.name === "Query");
    assert.ok(query);
    assert.notEqual(await workspace.observations.identity(query.target), stableKey);
    assert.ok(replaced.every((field) => field.value === null));
    assert.equal(dispatches, 1);

    await fill();
    await page.locator("input").first().fill("manual edit");
    assert.ok((await observe()).every((field) => field.value === null));
    await page.locator("input").first().fill("nodejs 资料");
    assert.ok((await observe()).every((field) => field.value === null));
    await fill();
    await page.goto("about:blank");
    await page.setContent('<input aria-label="Other" value="nodejs 资料">');
    assert.equal((await observe())[0]?.value, null);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
