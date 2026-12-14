import assert from "node:assert/strict";
import { test } from "node:test";
import { workbenchPermission } from "../../policy/src/workbench.ts";
import { interactionFacts } from "../src/interaction-facts.ts";
import { submissionTarget } from "../src/submission.ts";
import { chromium, WorkspacePage } from "../src/workbench.ts";

test("DOM permissions allow ordinary inputs and actual search forms, not sensitive or misleading controls", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: "<html></html>" }));
  try {
    // All URLs are intercepted; no real search or provider request is sent.
    await page.goto("https://www.bing.com/");
    const check = async (html: string, selector: string, action: "fill" | "click", expected: string) => {
      await page.setContent(html);
      const facts = await page.locator(selector).evaluate(interactionFacts);
      for (const grant of [false, true]) {
        const permission = workbenchPermission({ ...facts, action, formText: "" }, grant);
        assert.equal(permission.decision, expected, `${html}; site grant=${grant}`);
      }
      return facts;
    };
    const search =
      '<form action="/search"><input name="q" aria-label="Search" value="删除文件 支付接口 password"><button>Search</button></form>';
    assert.equal((await check(search, "input", "fill", "allow")).search, true);
    assert.equal((await check(search, "button", "click", "allow")).search, true);
    await check(
      '<form action="/search"><textarea name="q" aria-label="Search">支付接口文档</textarea><button>Search</button></form>',
      "button",
      "click",
      "allow",
    );
    for (const html of [
      "<label>标题<input></label>",
      "<label>备注<textarea></textarea></label>",
      '<input type="email" aria-label="联系人邮箱">',
      '<div contenteditable="true" aria-label="草稿"></div>',
      '<span id="title-label">标题</span><input aria-labelledby="title-label">',
      "<label>备注<textarea>支付接口文档、删除文件教程</textarea></label>",
    ])
      await check(html, "input,textarea,[contenteditable]", "fill", "allow");
    for (const html of [
      '<input type="password" aria-label="密码">',
      '<input autocomplete="one-time-code" aria-label="Code">',
      '<input autocomplete="cc-number" aria-label="Number">',
      "<label>身份证<input></label>",
      '<span id="code-label">验证码</span><input aria-labelledby="code-label">',
      '<span id="card-label">信用卡</span><input aria-labelledby="card-label" aria-label="Number">',
      '<input aria-label="API token">',
    ])
      await check(html, "input:last-of-type", "fill", "manual");
    const login =
      '<form><input name="password" type="password"><input aria-label="用户名"><button>登录</button></form>';
    await check(login, 'input[aria-label="用户名"]', "fill", "allow");
    await check(login, "button", "click", "manual");
    await check(
      '<form action="/search"><input name="q"><button formaction="/payment">Search</button></form>',
      "button",
      "click",
      "manual",
    );
    for (const html of [
      '<form action="/settings"><input aria-label="Display name"></form>',
      '<input aria-label="备注" oninput="void 0">',
      '<section data-autosave><input aria-label="备注"></section>',
      "<input>",
    ])
      await check(html, "input", "fill", "confirm");
    for (const html of [
      '<form action="/search" method="post"><input name="q"><button>Search</button></form>',
      '<form action="https://other.example/search"><input name="q"><button>Search</button></form>',
      '<form action="/search"><input name="q"><button formaction="/delete">Search</button></form>',
      '<form action="/search"><input name="q"><button formmethod="post">Search</button></form>',
      '<form action="/search"><input name="q"><button formtarget="_blank">Search</button></form>',
      '<form action="/search"><input name="q"><button>删除 Search</button></form>',
      "<button>Search</button>",
      "<form><button>Log in</button></form>",
      '<button type="button">preferences</button>',
    ])
      await check(html, "button", "click", "confirm");
    for (const html of [
      '<a href="/delete">继续</a>',
      '<a href="/?action=delete">继续</a>',
      '<a href="/settings" data-method="post">Preferences</a>',
      '<a href="/result" data-turbo-method="delete">查看</a>',
      '<a href="/result" onclick="void 0">查看</a>',
      '<a href="/result" download>下载</a>',
      '<a href="/result" role="button">执行</a>',
      '<a href="javascript:void(0)">下一页</a>',
      '<a href="mailto:test@example.com">联系</a>',
      "<a>下一页</a>",
    ]) {
      const facts = await check(html, "a", "click", "confirm");
      assert.equal(
        workbenchPermission({ ...facts, action: "click", formText: "" }, true).decision,
        "confirm",
      );
    }
    await check('<a href="/search?q=delete+payment">结果</a>', "a", "click", "allow");
    await check('<a href="/docs/nodejs">Node.js 文档</a>', "a", "click", "allow");
    await page.goto("https://fixture.example/");
    assert.equal((await check(search, "button", "click", "confirm")).search, false);
    await check(
      '<form role="search" action="/search"><input type="search" name="q"><button>搜索</button></form>',
      "button",
      "click",
      "allow",
    );
  } finally {
    await browser.close();
  }
});

test("submission bindings include effective overrides and selected field state; receipt follows the actual submitter", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const received: { path: string; method: string; body: string | null }[] = [];
  const html =
    '<form id="entry" action="/default" method="get"><input name="title" value="draft"><input type="checkbox" name="agree" value="yes"><select name="choice" multiple><option value="a" selected>A</option><option value="b">B</option></select></form><button form="entry" formaction="/actual" formmethod="post">提交</button>';
  await page.route("**/*", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path !== "/start") received.push({ path, method: request.method(), body: request.postData() });
    await route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: path === "/start" ? html : "<h1>Received</h1>",
    });
  });
  try {
    await page.goto("https://fixture.example/start");
    const { snapshot } = await workspace.observations.capture({
      workspaceId: "test",
      runId: "run",
      sessionId: "session",
      executionEpoch: 1,
    });
    const p = snapshot.observation;
    const button = p.elements.find((el) => el.name === "提交");
    assert.ok(button);
    const action = {
      type: "click" as const,
      target: {
        observationId: p.observationId,
        documentId: p.documentId,
        frameId: button.frameId,
        elementId: button.elementId,
      },
    };
    const original = await workspace.inspect(action, "profile");
    assert.equal(workbenchPermission(original.facts, true).decision, "confirm");
    assert.deepEqual(await page.locator("button").evaluate(submissionTarget), {
      url: "https://fixture.example/actual",
      method: "POST",
      target: "",
      enctype: "application/x-www-form-urlencoded",
      noValidate: false,
    });
    for (const [name, value] of [
      ["formaction", "/changed"],
      ["formmethod", "get"],
      ["formtarget", "_blank"],
      ["formenctype", "text/plain"],
      ["formnovalidate", ""],
      ["onclick", "void 'private-handler-marker'"],
      ["disabled", ""],
    ]) {
      assert.ok(name !== undefined && value !== undefined);
      const previous = await page.locator("button").getAttribute(name);
      await page
        .locator("button")
        .evaluate((node, attr) => node.setAttribute(attr.name, attr.value), { name, value });
      if (name === "disabled") {
        await assert.rejects(workspace.inspect(action, "profile"), /stale_observation/);
        await page.locator("button").evaluate((node) => node.removeAttribute("disabled"));
        continue;
      }
      const changed = await workspace.inspect(action, "profile");
      assert.notEqual(changed.binding.fingerprint, original.binding.fingerprint, name);
      assert.ok(!JSON.stringify(changed).includes("private-handler-marker"));
      await page
        .locator("button")
        .evaluate(
          (node, attr) =>
            attr.previous === null
              ? node.removeAttribute(attr.name)
              : node.setAttribute(attr.name, attr.previous),
          { name, previous },
        );
      assert.equal(
        (await workspace.inspect(action, "profile")).binding.fingerprint,
        original.binding.fingerprint,
      );
    }
    await page.locator('input[type="checkbox"]').check();
    const checked = await workspace.inspect(action, "profile");
    assert.notEqual(checked.binding.fingerprint, original.binding.fingerprint);
    assert.match(checked.binding.preview, /已勾选/);
    await page.locator("select").selectOption(["a", "b"]);
    const selected = await workspace.inspect(action, "profile");
    assert.notEqual(selected.binding.fingerprint, checked.binding.fingerprint);
    assert.match(selected.binding.preview, /a, b/);
    await page.locator('input[name="title"]').evaluate((node) => node.setAttribute("disabled", ""));
    const disabled = await workspace.inspect(action, "profile");
    assert.notEqual(disabled.binding.fingerprint, selected.binding.fingerprint);
    assert.match(disabled.binding.preview, /禁用，不提交/);
    let dispatches = 0;
    assert.equal(
      await workspace.perform(action, async () => {
        dispatches++;
      }),
      "click_delivered",
    );
    assert.equal(dispatches, 1);
    assert.deepEqual(received, [{ path: "/actual", method: "POST", body: "agree=yes&choice=a&choice=b" }]);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("WorkspacePage carries metadata into policy and invalidates binding when field effects change", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  try {
    await page.setContent(
      '<form><label>备注<input></label><input type="password" value="fixture-private-value"></form>',
    );
    const { snapshot } = await workspace.observations.capture({
      workspaceId: "test",
      runId: "run",
      sessionId: "session",
      executionEpoch: 1,
    });
    const observation = snapshot.observation;
    const element = observation.elements.find((item) => item.name === "备注");
    assert.ok(element);
    const action = {
      type: "fill" as const,
      text: "搜索支付接口",
      target: {
        observationId: observation.observationId,
        documentId: observation.documentId,
        frameId: element.frameId,
        elementId: element.elementId,
      },
    };
    const before = await workspace.inspect(action, "profile");
    assert.equal(workbenchPermission(before.facts, false).decision, "allow");
    assert.ok(
      !JSON.stringify(before).includes("fixture-private-value"),
      "neighboring credentials never enter bindings or policy facts",
    );
    let dispatches = 0;
    assert.equal(
      await workspace.perform(action, async () => {
        dispatches++;
      }),
      action.text,
    );
    assert.equal(dispatches, 1);
    await page
      .locator('input:not([type="password"])')
      .evaluate((node) => node.setAttribute("oninput", "void 0"));
    const after = await workspace.inspect(action, "profile");
    assert.equal(workbenchPermission(after.facts, false).decision, "confirm");
    assert.notEqual(after.binding.fingerprint, before.binding.fingerprint);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
