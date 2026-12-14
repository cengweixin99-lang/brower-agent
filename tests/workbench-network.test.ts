import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WorkspacePages } from "../apps/browser-worker/src/workbench/pages.ts";
import type { BrowserSession } from "../packages/contracts/src/workbench/index.ts";

test("workspace transport preserves streamed replies and cookies, blocks other origins and cancels reads", {
  timeout: 15000,
}, async () => {
  let posts = 0;
  let cookie = "";
  let canceled = false;
  const fixture = createServer((request, response) => {
    if (request.url === "/stream") {
      posts++;
      cookie = request.headers.cookie ?? "";
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      const timer = setTimeout(() => response.end("data: final\n\n"), 500);
      response.once("close", () => clearTimeout(timer));
    } else if (request.url === "/waiting") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: waiting\n\n");
      response.once("close", () => {
        canceled = true;
      });
    } else {
      response.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "test-login=yes; HttpOnly; Path=/",
      });
      response.end("<html><title>Local stream</title><body>Fixture</body></html>");
    }
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const address = fixture.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const directory = await mkdtemp(`${process.cwd()}/.data/workspace-network-`);
  const pages = new WorkspacePages(directory, [origin]);
  const session: BrowserSession = {
    id: randomUUID(),
    workspaceId: randomUUID(),
    profileId: randomUUID(),
    url: "about:blank",
    title: "",
    state: "open",
    instanceId: null,
    recovery: "none",
    notice: null,
  };
  try {
    const { page: workspace } = await pages.restore(session);
    await workspace.page.goto(origin);
    await workspace.page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "https://outside.example/article";
      link.textContent = "External article";
      document.body.append(link);
    });
    const observed = await workspace.observations.capture({
      workspaceId: session.workspaceId,
      runId: randomUUID(),
      sessionId: session.id,
      executionEpoch: 1,
    });
    const observation = observed.snapshot.observation;
    const link = observation.elements.find((element) => element.name === "External article");
    assert.ok(link);
    await assert.rejects(
      workspace.inspect(
        {
          type: "click",
          target: {
            observationId: observation.observationId,
            documentId: observation.documentId,
            frameId: link.frameId,
            elementId: link.elementId,
          },
        },
        session.profileId,
      ),
      /navigation_not_authorized:https:\/\/outside.example/,
    );
    assert.equal(workspace.page.url(), `${origin}/`);
    const result = await workspace.page.evaluate(async () => {
      const response = await fetch("/stream", { method: "POST", body: "local fixture" });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing stream");
      const first = new TextDecoder().decode((await reader.read()).value);
      let rest = "";
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        rest += new TextDecoder().decode(next.value);
      }
      const abort = new AbortController();
      const waiting = await fetch("/waiting", { signal: abort.signal });
      await waiting.body?.getReader().read();
      abort.abort();
      const blocked = await fetch(`http://localhost:${location.port}/forbidden`).then(
        () => false,
        () => true,
      );
      return { first, rest, blocked };
    });
    assert.equal(result.first, "data: first\n\n", "first chunk delivered before stream end");
    assert.equal(result.rest, "data: final\n\n");
    assert.equal(result.blocked, true);
    assert.equal(posts, 1, "transport never retries a submitted message");
    assert.equal(cookie, "test-login=yes");
    for (let i = 0; i < 20 && !canceled; i++) await delay(25);
    assert.equal(canceled, true);
  } finally {
    await pages.close();
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("public browsing admits HTTPS and rejects local addresses and credentials", async () => {
  const pages = new WorkspacePages("/tmp/unused", [], [], [], [], [], "about:blank", true);
  assert.equal(await pages.allows("https://8.8.8.8/"), true);
  for (const url of [
    "http://8.8.8.8/",
    "https://127.0.0.1/",
    "https://10.0.0.1/",
    "https://169.254.169.254/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://localhost/",
    "https://host.internal/",
    "https://user:secret@8.8.8.8/",
    "https://8.8.8.8:8443/",
  ])
    assert.equal(await pages.allows(url), false, url);
  const restricted = new WorkspacePages("/tmp/unused", []);
  assert.equal(await restricted.allows("https://8.8.8.8/"), false);
});
