import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAction } from "@pba/contracts/workbench";
import { workbenchPermission } from "../../policy/src/workbench.ts";
import {
  SearchVerificationError,
  searchDiagnostics,
  searchEvidence,
  searchFailureReason,
  waitForSearchResults,
} from "../src/search-results.ts";
import { chromium, WorkspacePage } from "../src/workbench.ts";

const query = "nodejs 资料";
const results =
  '<ol id="b_results"><li class="b_algo"><h2><a href="https://nodejs.org/en/learn">Node.js Learn</a></h2></li></ol>';
const form = `<form action="/search"><input name="q" aria-label="Search query" value="${query}"><button>Search</button></form>`;

test("public search navigates once and returns rendered sources even when the homepage is covered", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    const workspace = new WorkspacePage(page);
    const term = "AI agent & C++ 资料";
    let searches = 0;
    let dispatches = 0;
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname !== "/search")
        return route.fulfill({ contentType: "text/html", body: "<dialog open>Promotion</dialog>" });
      searches++;
      assert.deepEqual([...url.searchParams], [["q", term]]);
      await route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<input name="q" value="AI agent &amp; C++ 资料"><main></main>`,
      });
    });
    await page.goto("https://cn.bing.com/");
    await page.addInitScript((html) => {
      addEventListener("DOMContentLoaded", () =>
        setTimeout(() => document.querySelector("main")?.insertAdjacentHTML("beforeend", html), 300),
      );
    }, results);
    const receipt = JSON.parse(
      await workspace.perform(parseAction({ type: "search", query: term }), async () => {
        dispatches++;
      }),
    );
    assert.equal(receipt.kind, "search_results_verified");
    assert.deepEqual(receipt.results, [{ title: "Node.js Learn", url: "https://nodejs.org/en/learn" }]);
    assert.equal(searches, 1);
    assert.equal(dispatches, 1);
    await page.unrouteAll();
    await page.route("**/*", (route) =>
      route.fulfill({
        contentType: "text/html; charset=utf-8",
        status: 503,
        body: `<input name="q" value="AI agent &amp; C++ 资料"><div style="visibility:hidden">${results}</div>`,
      }),
    );
    await assert.rejects(
      workspace.perform(parseAction({ type: "search", query: term }), async () => {
        dispatches++;
      }),
      (error: unknown) => {
        assert.ok(error instanceof SearchVerificationError);
        assert.equal(error.diagnostic.reason, "search_results_hidden");
        assert.equal(error.diagnostic.responseStatus, 503);
        assert.equal(error.diagnostic.observationWindows, 1);
        assert.equal(error.diagnostic.resultNodes, 1);
        assert.equal(error.diagnostic.visibleResultNodes, 0);
        assert.equal(error.diagnostic.fieldQueryMatches, true);
        assert.doesNotMatch(error.message, /C\+\+|nodejs.org|资料/);
        return true;
      },
    );
    assert.equal(dispatches, 2);
  } finally {
    await browser.close();
  }
});

test("a committed search waits for hidden results to render without navigating again", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const page = await browser.newPage();
    const expected = { origin: "https://cn.bing.com", query };
    let requests = 0;
    await page.route("**/*", (route) => {
      requests++;
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `${form}<main style="visibility:hidden">${results}</main>`,
      });
    });
    await page.goto(`${expected.origin}/search?q=${encodeURIComponent(query)}`);
    const bounds = { responseStatus: 200, renderTimeoutMs: 1100 };
    await assert.rejects(waitForSearchResults(page, expected, null, 400, bounds), (error: unknown) => {
      assert.ok(error instanceof SearchVerificationError);
      assert.equal(error.diagnostic.reason, "search_results_hidden");
      assert.equal(error.diagnostic.observationWindows, 3);
      return true;
    });
    await page.evaluate(() => {
      setTimeout(() => document.querySelector("main")?.removeAttribute("style"), 700);
    });
    const evidence = await waitForSearchResults(page, expected, null, 500, {
      ...bounds,
      renderTimeoutMs: 2500,
    });
    assert.equal(evidence.results[0]?.url, "https://nodejs.org/en/learn");
    assert.equal(requests, 1);
  } finally {
    await browser.close();
  }
});

async function clickAction(workspace: WorkspacePage) {
  const { snapshot } = await workspace.observations.capture({
    workspaceId: "test",
    runId: "run",
    sessionId: "session",
    executionEpoch: 1,
  });
  const p = snapshot.observation;
  const button = p.elements.find((el) => el.name === "Search");
  assert.ok(button);
  return {
    type: "click" as const,
    target: {
      observationId: p.observationId,
      documentId: p.documentId,
      frameId: button.frameId,
      elementId: button.elementId,
    },
  };
}

test("search dispatches once and verifies native navigation or SPA results without requiring a network receipt", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    for (const [host, mode] of [
      ["www.bing.com", "native"],
      ["cn.bing.com", "spa"],
      ["www.google.com", "native"],
    ] as const) {
      const engineResults =
        host === "www.google.com"
          ? '<div id="search"><a href="https://nodejs.org/en/learn"><h3>Node.js Learn</h3></a></div>'
          : results;
      const page = await browser.newPage();
      const workspace = new WorkspacePage(page);
      let submissions = 0;
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/search") submissions++;
        const script =
          mode === "spa"
            ? `<script>document.querySelector('form').addEventListener('submit', event => {
          event.preventDefault(); document.body.dataset.submissions = String(Number(document.body.dataset.submissions || 0) + 1);
          history.pushState({}, '', '/search?q=' + encodeURIComponent(document.querySelector('input').value));
          setTimeout(() => document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(engineResults)}), 200);
        });</script>`
            : "";
        await route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: url.pathname === "/search" ? form + engineResults : form + script,
        });
      });
      try {
        await page.goto(`https://${host}/`);
        const action = await clickAction(workspace);
        const inspected = await workspace.inspect(action, "profile");
        assert.equal(workbenchPermission(inspected.facts, false).decision, "allow");
        let dispatches = 0;
        const receipt = await workspace.perform(action, async () => {
          dispatches++;
        });
        assert.equal(dispatches, 1);
        assert.match(receipt, /search_results_verified/);
        assert.match(receipt, /https:\/\/nodejs.org\/en\/learn/);
        assert.match(receipt, /have not been read/);
        assert.equal(new URL(page.url()).searchParams.get("q"), query);
        assert.equal(submissions, mode === "native" ? 1 : 0);
        if (mode === "spa") assert.equal(await page.locator("body").getAttribute("data-submissions"), "1");
      } finally {
        await workspace.observations.dispose();
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("Bing zero-sized submitter uses its visible native label once, with bound form policy and preflight", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  let submissions = 0;
  const home = `<form id="sb_form" action="/search"><input name="q" value="${query}" aria-label="Query">
    <input id="sb_form_go" type="submit" name="search" aria-label="Hidden Search" style="width:0;height:0;padding:0;border:0">
    </form><label for="sb_form_go" id="search_icon" aria-label="Search" tabindex="-1" style="display:block;width:48px;height:24px">⌕</label>`;
  await page.route("**/*", async (route) => {
    const submitted = new URL(route.request().url()).pathname === "/search";
    if (submitted) submissions++;
    await route.fulfill({ contentType: "text/html; charset=utf-8", body: submitted ? form + results : home });
  });
  try {
    await page.goto("https://cn.bing.com/");
    const action = await clickAction(workspace);
    const handle = await workspace.observations.resolve(action.target);
    assert.equal(await handle.evaluate((node) => node.tagName), "LABEL");
    await handle.dispose();
    const inspected = await workspace.inspect(action, "profile");
    assert.equal(workbenchPermission(inspected.facts, false).decision, "allow");
    assert.match(inspected.binding.preview, /nodejs 资料/);
    await page.locator("#search_icon").evaluate((node) => {
      const scope = document.createElement("section");
      scope.setAttribute("aria-label", "支付");
      node.replaceWith(scope);
      scope.append(node);
    });
    const sensitiveSurface = await workspace.inspect(action, "profile");
    assert.equal(workbenchPermission(sensitiveSurface.facts, false).decision, "manual");
    assert.doesNotMatch(sensitiveSurface.binding.preview, /nodejs/);
    await page.locator("#search_icon").evaluate((node) => node.parentElement?.replaceWith(node));
    await page.locator("#sb_form_go").evaluate((node) => node.setAttribute("formaction", "/payment"));
    const payment = await workspace.inspect(action, "profile");
    assert.equal(workbenchPermission(payment.facts, false).decision, "manual");
    assert.notEqual(payment.binding.fingerprint, inspected.binding.fingerprint);
    await page.locator("#sb_form_go").evaluate((node) => node.removeAttribute("formaction"));
    await page.locator("#search_icon").evaluate((node) => node.setAttribute("onclick", "return false"));
    assert.equal(
      workbenchPermission((await workspace.inspect(action, "profile")).facts, false).decision,
      "confirm",
    );
    await page.locator("#search_icon").evaluate((node) => node.removeAttribute("onclick"));
    assert.equal(
      (await workspace.inspect(action, "profile")).binding.fingerprint,
      inspected.binding.fingerprint,
    );
    await page
      .locator("body")
      .evaluate((node) =>
        node.insertAdjacentHTML(
          "beforeend",
          '<div id="cover" style="position:fixed;inset:0;z-index:999"></div>',
        ),
      );
    let dispatches = 0;
    await assert.rejects(
      workspace.perform(action, async () => {
        dispatches++;
      }),
      /search_target_not_actionable/,
    );
    assert.equal(dispatches, 0);
    assert.equal(submissions, 0);
    await page.locator("#cover").evaluate((node) => node.remove());
    const receipt = await workspace.perform(action, async () => {
      dispatches++;
    });
    assert.match(receipt, /search_results_verified/);
    assert.equal(dispatches, 1);
    assert.equal(submissions, 1);
    await page.goto("https://cn.bing.com/");
    const { snapshot } = await workspace.observations.capture({
      workspaceId: "test",
      runId: "run",
      sessionId: "session",
      executionEpoch: 1,
    });
    assert.ok(!snapshot.observation.elements.some((el) => el.name === "Hidden Search"));
    const fresh = await clickAction(workspace);
    await page.locator("#search_icon").evaluate((node) => {
      (node as HTMLElement).style.width = "0";
    });
    await assert.rejects(
      workspace.perform(fresh, async () => {
        dispatches++;
      }),
      /stale_observation/,
    );
    assert.equal(dispatches, 1);
    await page.locator("#search_icon").evaluate((node) => {
      (node as HTMLElement).style.width = "48px";
    });
    const enabled = await clickAction(workspace);
    await page.locator("#sb_form_go").evaluate((node) => node.setAttribute("disabled", ""));
    await assert.rejects(workspace.inspect(enabled, "profile"), /stale_observation/);
    await page.locator("#sb_form_go").evaluate((node) => node.removeAttribute("disabled"));
    await page.locator("#search_icon").evaluate((node) => node.setAttribute("for", "another-control"));
    await assert.rejects(workspace.inspect(enabled, "profile"), /stale_observation/);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("HTTP success without results remains unverified and never retries submission", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  let submissions = 0;
  await page.route("**/*", async (route) => {
    if (new URL(route.request().url()).pathname === "/search") submissions++;
    await route.fulfill({ contentType: "text/html; charset=utf-8", body: form });
  });
  try {
    await page.goto("https://www.bing.com/");
    let dispatches = 0;
    await assert.rejects(
      workspace.perform(await clickAction(workspace), async () => {
        dispatches++;
      }),
      (error: unknown) => {
        assert.ok(error instanceof SearchVerificationError);
        assert.equal(error.code, "search_results_unverified");
        assert.equal(error.diagnostic.reason, "search_results_missing");
        assert.equal(error.diagnostic.responseStatus, 200);
        assert.equal(error.diagnostic.searchRequests, 1);
        assert.equal(error.diagnostic.visibleResultNodes, 0);
        assert.equal(error.diagnostic.observationWindows, 2);
        assert.doesNotMatch(JSON.stringify(error.diagnostic), /nodejs|资料|https:/);
        return true;
      },
    );
    assert.equal(dispatches, 1);
    assert.equal(submissions, 1);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("late SPA results recover read-only; prevented submission produces sanitized evidence without retry", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    for (const mode of ["late", "prevented"] as const) {
      const page = await browser.newPage();
      const workspace = new WorkspacePage(page);
      await page.route("**/*", (route) =>
        route.fulfill({
          contentType: "text/html; charset=utf-8",
          body:
            form +
            `<script>
        document.querySelector('form').addEventListener('submit', event => {
          event.preventDefault(); document.body.dataset.submits = String(Number(document.body.dataset.submits || 0) + 1);
          ${
            mode === "late"
              ? `history.pushState({}, '', '/search?q=' + encodeURIComponent(document.querySelector('input').value));
          setTimeout(() => document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(results)}), 5500);`
              : ""
          }
        });</script>`,
        }),
      );
      try {
        await page.goto("https://cn.bing.com/");
        const action = await clickAction(workspace);
        let dispatches = 0;
        const perform = () =>
          workspace.perform(action, async () => {
            dispatches++;
          });
        if (mode === "late") {
          const result = JSON.parse(await perform());
          assert.equal(result.kind, "search_results_verified");
          assert.equal(result.diagnostics.observationWindows, 2);
        } else {
          await assert.rejects(perform(), (error: unknown) => {
            assert.ok(error instanceof SearchVerificationError);
            assert.equal(error.diagnostic.reason, "search_path_mismatch");
            const report = JSON.parse(error.message);
            assert.equal(report.kind, "search_results_unverified");
            assert.equal(report.diagnostics.events.submits, 1);
            assert.equal(report.diagnostics.events.preventedSubmits, 1);
            assert.equal(report.diagnostics.events.pointerDowns, 1);
            assert.equal(report.diagnostics.events.pointerUps, 1);
            assert.equal(report.diagnostics.events.documentClicks, 1);
            assert.equal(report.diagnostics.events.downOnSurface, true);
            assert.equal(report.diagnostics.events.upOnSurface, true);
            assert.equal(report.diagnostics.searchRequests, 0);
            assert.equal(report.diagnostics.dom.searchPath, false);
            assert.equal(report.diagnostics.dom.fieldQueryMatches, true);
            assert.doesNotMatch(error.message, /nodejs|资料|https:/);
            return true;
          });
        }
        assert.equal(dispatches, 1);
        assert.equal(await page.locator("body").getAttribute("data-submits"), "1");
      } finally {
        await workspace.observations.dispose();
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test("verification rejects stale, mismatched, hidden and challenge results", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  await page.route("**/*", (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: form + results }),
  );
  const expected = { origin: "https://www.bing.com", query };
  try {
    await page.goto(`${expected.origin}/search?q=${encodeURIComponent(query)}`);
    const before = await page.evaluate(searchEvidence, { ...expected, baseline: true });
    assert.ok(before);
    assert.equal(searchFailureReason(null), "search_page_unreadable");
    const predicates = await page.evaluate(searchDiagnostics, expected);
    assert.equal(searchFailureReason(predicates), "search_evidence_unconfirmed");
    for (const [key, value, reason] of [
      ["challenge", true, "search_challenge"],
      ["sameOrigin", false, "search_origin_changed"],
      ["searchPath", false, "search_path_mismatch"],
      ["urlQueryMatches", false, "search_query_mismatch"],
      ["fieldQueryMatches", false, "search_field_mismatch"],
      ["resultNodes", 0, "search_results_missing"],
      ["visibleResultNodes", 0, "search_results_hidden"],
    ] as const)
      assert.equal(searchFailureReason({ ...predicates, [key]: value }), reason);
    await assert.rejects(waitForSearchResults(page, expected, before, 450), /search_results_unverified/);
    await page.evaluate(() => history.replaceState({}, "", "/search?q=wrong"));
    assert.equal(await page.evaluate(searchEvidence, expected), null);
    await page.evaluate((q) => history.replaceState({}, "", `/search?q=${encodeURIComponent(q)}`), query);
    await page.locator('input[name="q"]').fill("different query");
    assert.equal(await page.evaluate(searchEvidence, expected), null);
    await page.locator('input[name="q"]').fill(query);
    await page.locator("#b_results").evaluate((node) => node.setAttribute("hidden", ""));
    assert.equal(await page.evaluate(searchEvidence, expected), null);
    await page.locator("#b_results").evaluate((node) => node.removeAttribute("hidden"));
    await page
      .locator("body")
      .evaluate((node) => node.insertAdjacentHTML("beforeend", '<div id="b_captcha">Verify</div>'));
    assert.equal(await page.evaluate(searchEvidence, expected), null);
    await page.locator("#b_captcha").evaluate((node) => node.remove());
    // Merely changing the URL/query is not fresh evidence for old result nodes.
    await assert.rejects(waitForSearchResults(page, expected, before, 450), /search_results_unverified/);
  } finally {
    await browser.close();
  }
});
