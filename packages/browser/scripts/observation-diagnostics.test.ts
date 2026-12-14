import assert from "node:assert/strict";
import { test } from "node:test";
import { PageObservations } from "../src/observations.ts";
import { chromium, WorkspacePage } from "../src/workbench.ts";

const identity = { workspaceId: "test", runId: "run", sessionId: "session", executionEpoch: 1 };

async function target(observations: PageObservations, name: string) {
  const { snapshot } = await observations.capture(identity);
  const p = snapshot.observation;
  const field = p.elements.find((element) => element.name === name);
  assert.ok(field);
  return {
    observationId: p.observationId,
    documentId: p.documentId,
    frameId: field.frameId,
    elementId: field.elementId,
  };
}

test("interactive target survives unrelated frame churn, but strict snapshots and target frame navigation remain fenced", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const strict = new PageObservations(page, "strict");
  try {
    await page.setContent(
      '<input aria-label="main"><iframe name="target" srcdoc="<input aria-label=child>"></iframe>',
    );
    await page
      .frames()
      .find((frame) => frame.name() === "target")
      ?.waitForSelector("input");
    const main = await target(workspace.observations, "main");
    // Isolate strict DOM revision fencing from screenshot mask instrumentation.
    const screenshot = page.screenshot.bind(page);
    page.screenshot = async () => Buffer.alloc(0);
    const strictMain = await target(strict, "main").finally(() => {
      page.screenshot = screenshot;
    });
    await page.evaluate(() => {
      const frame = document.createElement("iframe");
      frame.name = "unrelated";
      document.body.append(frame);
    });
    const unrelated = page.frames().find((frame) => frame.name() === "unrelated");
    assert.ok(unrelated);
    await unrelated.goto("about:blank?ad");
    await workspace.observations.validate(main);
    await assert.rejects(strict.validate(strictMain), /stale_observation/);
    await page.locator('iframe[name="unrelated"]').evaluate((node) => node.remove());
    let dispatches = 0;
    assert.equal(
      await workspace.perform({ type: "fill", target: main, text: "once" }, async () => {
        dispatches++;
      }),
      "once",
    );
    assert.equal(dispatches, 1);
    const child = await target(workspace.observations, "child");
    const frame = page.frames().find((frame) => frame.name() === "target");
    assert.ok(frame);
    await frame.goto("about:blank?changed");
    await assert.rejects(
      workspace.inspect({ type: "fill", target: child, text: "never" }, "profile"),
      /stale_observation:document_or_frame_changed/,
    );
    assert.equal(dispatches, 1);
  } finally {
    await strict.dispose();
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("search preflight reports interception without leaking overlay contents or dispatching", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  try {
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<form action="/search"><input name="q" value="private-query"><button>Search</button></form><div style="position:fixed;inset:0;z-index:100">private-overlay</div>',
      }),
    );
    await page.goto("https://cn.bing.com/");
    const button = await target(workspace.observations, "Search");
    let dispatches = 0;
    await assert.rejects(
      workspace.perform({ type: "click", target: button }, async () => {
        dispatches++;
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /^search_target_not_actionable:/);
        const report = JSON.parse(error.message.slice(error.message.indexOf(":") + 1));
        assert.equal(report.intercepted, true);
        assert.equal(report.diagnostics.centerHitsTarget, false);
        assert.equal(report.diagnostics.centerInViewport, true);
        assert.doesNotMatch(error.message, /private-query|private-overlay/);
        return true;
      },
    );
    assert.equal(dispatches, 0);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("stale target diagnostics distinguish identity, detached, hidden, disabled and changed targets without page data", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  try {
    for (const reason of [
      "observation_id_mismatch",
      "document_id_mismatch",
      "node_detached",
      "node_not_visible",
      "node_disabled",
      "signature_changed",
      "document_or_frame_changed",
    ] as const) {
      await page.setContent('<input aria-label="Private fixture" value="never-expose-this">');
      const { snapshot } = await workspace.observations.capture({
        workspaceId: "test",
        runId: "run",
        sessionId: "session",
        executionEpoch: 1,
      });
      const observation = snapshot.observation;
      const field = observation.elements[0];
      assert.ok(field);
      const target = {
        observationId: observation.observationId,
        documentId: observation.documentId,
        frameId: field.frameId,
        elementId: field.elementId,
      };
      if (reason === "observation_id_mismatch") target.observationId = "wrong";
      if (reason === "document_id_mismatch") target.documentId = "wrong";
      await page.evaluate((reason) => {
        const node = document.querySelector("input");
        if (!node) throw new Error("missing fixture");
        if (reason === "node_detached") node.replaceWith(node.cloneNode(true));
        if (reason === "node_not_visible") node.style.display = "none";
        if (reason === "node_disabled") node.disabled = true;
        if (reason === "signature_changed") node.setAttribute("aria-label", "never-expose-this");
      }, reason);
      if (reason === "document_or_frame_changed") await page.goto("about:blank?changed");
      await assert.rejects(
        workspace.inspect({ type: "fill", target, text: "draft" }, "profile"),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, `stale_observation:${reason}`);
          assert.doesNotMatch(error.message, /Private|never-expose/);
          return true;
        },
      );
    }
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
