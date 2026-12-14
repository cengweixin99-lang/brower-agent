import "../src/environment.ts";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { test } from "node:test";
import { chromium } from "playwright";
import { PageObservations } from "../src/observations.ts";
import { hideAgentPointer, moveAgentPointer } from "../src/pointer.ts";

test("Agent pointer follows real mouse movement, preserves targets and yields on handoff", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const observations = new PageObservations(page, "pointer-tab", true);
  const identity = { workspaceId: "pointer", runId: "run", sessionId: "session", executionEpoch: 1 };
  try {
    await page.setContent(
      '<h1>Pointer fixture</h1><button type="button" style="margin:150px">Search</button><output>0</output>',
    );
    const events = await page.evaluateHandle(() => {
      const state = { moves: [] as { x: number; y: number }[], clicks: 0 };
      document.addEventListener("mousemove", (event) =>
        state.moves.push({ x: event.clientX, y: event.clientY }),
      );
      document.querySelector("button")?.addEventListener("click", () => {
        state.clicks++;
      });
      return state;
    });
    const before = await observations.capture(identity);
    const element = before.snapshot.observation.elements.find((item) => item.name === "Search");
    assert.ok(element);
    const target = {
      observationId: before.snapshot.observation.observationId,
      documentId: before.snapshot.observation.documentId,
      frameId: element.frameId,
      elementId: element.elementId,
    };
    const button = await observations.resolve(target);
    await moveAgentPointer(page, button, new AbortController().signal, Date.now() + 5000);
    await button.click();
    await button.dispose();
    const recorded = await events.jsonValue();
    assert.equal(recorded.clicks, 1);
    assert.ok(new Set(recorded.moves.map((point) => `${point.x},${point.y}`)).size >= 10);
    const box = await page.locator("button").boundingBox();
    assert.ok(box);
    const last = recorded.moves.at(-1);
    assert.ok(
      last &&
        Math.abs(last.x - (box.x + box.width / 2)) < 2 &&
        Math.abs(last.y - (box.y + box.height / 2)) < 2,
    );
    await observations.validate(target);
    const after = await observations.capture(identity);
    assert.equal(after.snapshot.observation.text, before.snapshot.observation.text);
    assert.deepEqual(
      after.snapshot.observation.elements.map((item) => item.name),
      ["Search"],
    );
    assert.equal(
      await page.locator("[data-agent-pointer]").evaluate((node) => getComputedStyle(node).display),
      "block",
    );
    await mkdir(".data/screenshots", { recursive: true });
    await page.screenshot({ path: ".data/screenshots/agent-pointer.png" });
    await hideAgentPointer(page);
    assert.equal(
      await page.locator("[data-agent-pointer]").evaluate((node) => getComputedStyle(node).display),
      "none",
    );

    const handle = await page.locator("button").elementHandle();
    assert.ok(handle);
    const abort = new AbortController();
    // Abort after a real movement event, while the animation is in progress.
    await page.mouse.move(0, 0);
    await page.exposeFunction("abortPointer", () => abort.abort());
    await page.evaluate(() =>
      document.addEventListener(
        "mousemove",
        () => {
          void (window as unknown as { abortPointer(): Promise<void> }).abortPointer();
        },
        { once: true },
      ),
    );
    await assert.rejects(moveAgentPointer(page, handle, abort.signal, Date.now() + 5000), {
      name: "AbortError",
    });
    assert.equal((await events.jsonValue()).clicks, 1);
    await handle.dispose();

    await page.goto("about:blank");
    await page.setContent('<button type="button">New page</button>');
    const next = await page.locator("button").elementHandle();
    assert.ok(next);
    await moveAgentPointer(page, next, new AbortController().signal, Date.now() + 5000);
    assert.equal(await page.locator("[data-agent-pointer]").count(), 1);
    await next.dispose();
  } finally {
    await observations.dispose();
    await browser.close();
  }
});
