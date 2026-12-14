import "../src/environment.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { chromium } from "playwright";
import { scrollPage } from "../src/scroll.ts";
import { WorkspacePage } from "../src/workbench.ts";

test("scroll selects the reading pane, reports progress and boundary, and respects revocation", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const workspace = new WorkspacePage(page);
  const scroll = async (direction: "up" | "down", pixels = 4000, signal = new AbortController().signal) => {
    signal.throwIfAborted();
    const result = await scrollPage(page, direction, pixels);
    assert.ok(result);
    return JSON.parse(result) as { position: number; maximum: number; moved: boolean; atBoundary: boolean };
  };
  try {
    await page.setContent(`<style>body{margin:0;overflow:hidden;display:flex}nav{width:180px;height:700px;overflow:auto}
      main{height:700px;flex:1;overflow:auto;scroll-behavior:smooth}article{height:24000px}
      textarea{position:fixed;bottom:0;right:0;height:60px;width:600px}</style>
      <nav><div style="height:30000px">Sidebar</div></nav><main><article>Long conversation</article></main>
      <textarea aria-label="Message">${"Draft\n".repeat(300)}</textarea>`);
    for (let index = 1; index <= 5; index++) {
      const result = await scroll("down");
      assert.equal(result.position, index * 4000);
      assert.equal(result.moved, true);
      assert.equal(result.atBoundary, false);
    }
    assert.equal(await page.locator("nav").evaluate((n) => n.scrollTop), 0);
    assert.equal(await page.locator("textarea").evaluate((n) => n.scrollTop), 0);
    assert.equal(await page.evaluate(() => window.scrollY), 0);
    const end = await scroll("down");
    assert.equal(end.position, end.maximum);
    const stalled = await scroll("down");
    assert.equal(stalled.moved, false);
    assert.equal(stalled.atBoundary, true);
    assert.equal((await scroll("up", 500)).position, end.maximum - 500);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      workspace.perform({ type: "scroll", direction: "down" }, async () =>
        controller.signal.throwIfAborted(),
      ),
    );
    assert.equal(await page.locator("main").evaluate((n) => n.scrollTop), end.maximum - 500);
    // Ordinary documents still scroll, even with a narrow scrollable sidebar.
    await page.setContent(
      '<body style="margin:0;height:20000px"><nav style="position:fixed;width:100px;height:700px;overflow:auto"><div style="height:30000px">Sidebar</div></nav>Document</body>',
    );
    assert.equal((await scroll("down", 600)).position, 600);
    assert.equal(await page.evaluate(() => window.scrollY), 600);
    assert.equal(await page.locator("nav").evaluate((n) => n.scrollTop), 0);

    // Long scrolled pages surface current viewport text at the top of observations.
    const filler = Array.from(
      { length: 20 },
      (_, i) =>
        `<section style="min-height:300px"><h2>Item-${i + 1}</h2><p>${
          i === 14 ? "TARGET-MID-MARKER-9988" : "Filler catalog paragraph ".repeat(12)
        }</p></section>`,
    ).join("");
    await page.setContent(`<main>${filler}</main>`);
    await page.evaluate(() => window.scrollTo(0, 0));
    const identity = {
      workspaceId: randomUUID(),
      sessionId: randomUUID(),
      runId: randomUUID(),
      executionEpoch: 1,
    };
    const topObs = await workspace.observations.capture(identity);
    assert.ok(!topObs.snapshot.observation.text.startsWith("[Viewport scroll"));
    await scroll("down", 4300);
    const midObs = await workspace.observations.capture(identity);
    assert.match(midObs.snapshot.observation.text, /^\[Viewport scroll \d+\/\d+\]/);
    assert.ok(midObs.snapshot.observation.text.slice(0, 2000).includes("TARGET-MID-MARKER-9988"));
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
