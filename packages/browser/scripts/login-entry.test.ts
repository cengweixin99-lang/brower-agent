import assert from "node:assert/strict";
import { test } from "node:test";
import type { Execution } from "@pba/contracts/workbench";
import { workbenchPermission } from "../../policy/src/workbench.ts";
import { chromium, classifyLoginUrl, WorkspacePage } from "../src/workbench.ts";

test("extracting a resume file control reads only its DOM value without opening a chooser", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  let choosers = 0;
  page.on("filechooser", () => choosers++);
  try {
    await page.setContent('<label>选择简历<input type="file" accept=".pdf,.docx"></label>');
    const observed = await workspace.observe({
      run: { workspaceId: "workspace", id: "run", epoch: 1 },
      session: { id: "session" },
    } as Execution);
    const input = observed.elements.find((e) => e.name === "选择简历");
    assert.ok(input);
    const action = { type: "extract" as const, target: input.target };
    const { facts } = await workspace.inspect(action, "profile");
    assert.equal(facts.file, true);
    assert.equal(workbenchPermission(facts, false).decision, "allow");
    assert.deepEqual(JSON.parse(await workspace.perform(action, async () => {})), {
      kind: "file_control",
      selectedCount: 0,
      accept: ".pdf,.docx",
      multiple: false,
      note: "DOM metadata only; no file contents read or uploaded. Empty selection is a confirmed state, not a failed read.",
    });
    assert.equal(choosers, 0);
    assert.equal(
      await page
        .locator("input")
        .evaluate((node) => (node instanceof HTMLInputElement ? node.files?.length : -1)),
      0,
    );
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("unassociated field labels use a unique local container, not hidden errors or neighbouring fields", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  try {
    await page.setContent(`<div><p>姓名* <span hidden>格式错误</span></p><div><input value="private-value"></div></div>
      <div><p>公司名称*</p><div><input></div></div>
      <div><p>联系方式</p><input placeholder="区号"><input placeholder="电话"></div>
      <div><p>附近文字</p><input aria-label="明确名称"></div>`);
    const observed = await workspace.observe({
      run: { workspaceId: "workspace", id: "run", epoch: 1 },
      session: { id: "session" },
    } as Execution);
    assert.deepEqual(
      observed.elements.map((e) => e.name),
      ["姓名*", "公司名称*", "区号", "电话", "明确名称"],
    );
    assert.ok(!JSON.stringify(observed.elements).includes("private-value"));
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("no-op JavaScript anchors remain gated UI clicks; executable URLs remain blocked", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(
    page,
    [],
    [],
    undefined,
    async (url) => new URL(url).protocol === "https:",
  );
  try {
    await page.setContent(
      '<a id="entry" href="javascript:void(0)">申请岗位</a><script>document.querySelector("#entry").addEventListener("click",()=>document.body.dataset.open="true");</script>',
    );
    for (const href of [
      "javascript:void(0)",
      "javascript:;",
      "javascript:void(0);alert(1)",
      "javascript:alert(1)",
    ]) {
      await page.locator("#entry").evaluate((node, href) => node.setAttribute("href", href), href);
      const { snapshot } = await workspace.observations.capture({
        workspaceId: "w",
        runId: "r",
        sessionId: "s",
        executionEpoch: 1,
      });
      const p = snapshot.observation;
      const e = p.elements[0];
      assert.ok(e);
      const action = {
        type: "click" as const,
        target: {
          observationId: p.observationId,
          documentId: p.documentId,
          frameId: e.frameId,
          elementId: e.elementId,
        },
      };
      if (href.includes("alert")) {
        await assert.rejects(workspace.inspect(action, "profile"), /navigation_not_authorized/);
        continue;
      }
      const { facts } = await workspace.inspect(action, "profile");
      assert.equal(workbenchPermission(facts, false).decision, "confirm");
      await workspace.perform(action, async () => {});
      assert.equal(await page.locator("body").getAttribute("data-open"), "true");
    }
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("Tencent job search is navigation; lookalike and autosubmit fields are not trusted search", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: '<div class="header-search"><input class="search-input" placeholder="搜索工作岗位"><span class="search-btn" style="cursor:pointer">查看工作岗位</span></div>',
    }),
  );
  try {
    for (const variant of ["official", "lookalike", "autosubmit"] as const) {
      await page.goto(
        `https://${variant === "lookalike" ? "example.com" : "careers.tencent.com"}/search.html`,
      );
      if (variant === "autosubmit")
        await page.locator(".header-search").evaluate((node) => node.setAttribute("data-autosubmit", "true"));
      const { snapshot } = await workspace.observations.capture({
        workspaceId: "w",
        runId: "r",
        sessionId: "s",
        executionEpoch: 1,
      });
      const p = snapshot.observation;
      for (const element of p.elements) {
        const target = {
          observationId: p.observationId,
          documentId: p.documentId,
          frameId: element.frameId,
          elementId: element.elementId,
        };
        const action =
          element.role === "textbox"
            ? { type: "fill" as const, target, text: "前端" }
            : { type: "click" as const, target };
        const { facts } = await workspace.inspect(action, "profile");
        assert.equal(facts.search, variant === "official");
        if (variant === "official") assert.equal(workbenchPermission(facts, false).decision, "allow");
      }
    }
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("custom login entry is observable and opens before human credentials; lookalikes stay gated", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const execution = {
    run: { workspaceId: "workspace", id: "run", epoch: 1 },
    session: { id: "session" },
  } as Execution;
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<div class="login"><div class="login-btn" style="cursor:pointer">登录</div></div><div>普通文字</div><div hidden style="cursor:pointer">隐藏按钮</div><button><span style="cursor:pointer">原生按钮</span></button><script>document.querySelector('.login-btn').addEventListener('click',()=>{document.querySelector('.login').remove();document.body.insertAdjacentHTML('beforeend','<form><label>验证码<input autocomplete="one-time-code" aria-label="验证码"></label><button>登录</button></form>');});</script>`,
    }),
  );
  try {
    for (const variant of ["official", "lookalike", "credential-form", "autosubmit", "disabled"] as const) {
      await page.goto(`https://${variant === "lookalike" ? "example.com" : "careers.tencent.com"}/`);
      if (variant === "credential-form")
        await page.locator(".login").evaluate((node) => {
          const form = document.createElement("form");
          node.replaceWith(form);
          form.append(node);
          form.insertAdjacentHTML("beforeend", '<input type="password" aria-label="密码">');
        });
      if (variant === "autosubmit")
        await page.locator(".login").evaluate((node) => node.setAttribute("data-autosubmit", "true"));
      if (variant === "disabled")
        await page.locator(".login-btn").evaluate((node) => node.setAttribute("aria-disabled", "true"));
      const observed = await workspace.observe(execution);
      assert.ok(!observed.elements.some((e) => ["普通文字", "隐藏按钮"].includes(e.name)));
      assert.equal(observed.elements.filter((e) => e.name === "原生按钮").length, 1);
      const login = observed.elements.find((e) => e.name === "登录");
      if (variant === "disabled") {
        assert.equal(login, undefined);
        continue;
      }
      assert.ok(login);
      const action = { type: "click" as const, target: login.target };
      const facts = (await workspace.inspect(action, "profile")).facts;
      assert.equal(workbenchPermission(facts, false).decision === "allow", variant === "official");
      if (variant !== "official") continue;
      let dispatches = 0;
      await workspace.perform(action, async () => {
        dispatches++;
      });
      assert.equal(dispatches, 1);
      const credentials = await workspace.observe(execution);
      const otp = credentials.elements.find((e) => e.name === "验证码");
      assert.ok(otp, "credential UI must actually open before handoff");
      const fill = await workspace.inspect({ type: "fill", target: otp.target, text: "000000" }, "profile");
      assert.equal(workbenchPermission(fill.facts, false).decision, "manual");
      assert.equal(await page.locator("input").inputValue(), "");
      await assert.rejects(workspace.inspect(action, "profile"), /stale_observation/);
    }
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

function jpegDimensions(base64: string): { width: number; height: number } {
  const buf = Buffer.from(base64, "base64");
  assert.equal(buf[0], 0xff, "JPEG must start with 0xff");
  assert.equal(buf[1], 0xd8, "JPEG must have SOI marker 0xd8");
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) break;
    const marker = buf[offset + 1];
    const length = buf.readUInt16BE(offset + 2);
    if (marker === 0xc0 || marker === 0xc2) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  throw new Error("JPEG SOF marker not found");
}

test("classifyLoginUrl and inspectHandoffState detect login walls, QR cues, errors, and post-login receipts", async () => {
  assert.equal(classifyLoginUrl("https://passport.jd.com/new/login.aspx"), true);
  assert.equal(classifyLoginUrl("https://login.taobao.com/havanaone/login/login.htm"), true);
  assert.equal(classifyLoginUrl("https://mobile.yangkeduo.com/login.html?from=goods"), true);
  assert.equal(classifyLoginUrl("https://item.jd.com/100209876543.html"), false);
  assert.equal(classifyLoginUrl("https://www.apple.com.cn/shop/buy-iphone/iphone-17-pro"), false);
  assert.equal(classifyLoginUrl("https://detail.tmall.com/item.htm?id=987654"), false);

  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const workspace = new WorkspacePage(page);
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url.includes("passport.jd.com")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>京东-欢迎登录</title></head><body style="margin:40px">
          <div class="qrcode-box"><h2>打开京东App扫码登录</h2><canvas id="jd-qr" width="180" height="180" style="display:block;width:180px;height:180px;background:#fff;border:2px solid #000"></canvas></div>
          <div role="alert" class="login-error">二维码已过期，请刷新重试</div>
        </body></html>`,
      });
    }
    if (url.includes("account.example.com")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>Sign in</title></head><body>
          <form><input type="text" placeholder="手机号"><input type="password" value="secret123"></form>
        </body></html>`,
      });
    }
    return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<html><head><title>iPhone 17 Pro 256GB - 京东自营</title></head><body>
        <h1>Apple iPhone 17 Pro 256GB</h1><p>京东价 ¥8999.00</p>
      </body></html>`,
    });
  });
  try {
    await page.goto("https://passport.jd.com/new/login.aspx");
    const qrStatus = await workspace.inspectHandoffState(true);
    assert.equal(qrStatus.requiresLogin, true);
    assert.equal(qrStatus.gateKind, "login_qr");
    assert.equal(qrStatus.hasQrCode, true);
    assert.equal(qrStatus.hasPasswordInput, false);
    assert.match(qrStatus.loginError ?? "", /二维码已过期/);
    assert.equal(qrStatus.mimeType, "image/jpeg");
    assert.ok(qrStatus.screenshot && qrStatus.screenshot.length > 100);
    assert.ok(qrStatus.qrScreenshot && qrStatus.qrScreenshot.length > 100);
    const qrDims = jpegDimensions(qrStatus.qrScreenshot);
    const fullDims = jpegDimensions(qrStatus.screenshot);
    assert.ok(qrDims.width >= 180 && qrDims.width <= 260, `expected cropped QR width, got ${qrDims.width}`);
    assert.ok(
      qrDims.height >= 180 && qrDims.height <= 260,
      `expected cropped QR height, got ${qrDims.height}`,
    );
    assert.ok(qrDims.width < fullDims.width && qrDims.height < fullDims.height);

    const qrNoImage = await workspace.inspectHandoffState(false);
    assert.equal(qrNoImage.gateKind, "login_qr");
    assert.equal(qrNoImage.screenshot, null);
    assert.equal(qrNoImage.qrScreenshot, null);

    await page.goto("https://account.example.com/signin");
    const pwdStatus = await workspace.inspectHandoffState(false);
    assert.equal(pwdStatus.requiresLogin, true);
    assert.equal(pwdStatus.gateKind, "login_form");
    assert.equal(pwdStatus.hasPasswordInput, true);
    assert.equal(pwdStatus.screenshot, null);
    assert.equal(pwdStatus.qrScreenshot, null);

    await page.goto("https://item.jd.com/100209876543.html");
    const productStatus = await workspace.inspectHandoffState(false);
    assert.equal(productStatus.requiresLogin, false);
    assert.equal(productStatus.gateKind, "none");
    assert.equal(productStatus.hasQrCode, false);
    assert.equal(productStatus.hasPasswordInput, false);
    assert.equal(productStatus.loginError, null);
    assert.equal(productStatus.qrScreenshot, null);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("inspectHandoffState classifies all 5 gate kinds with priority and never crops password inputs into qrScreenshot", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const workspace = new WorkspacePage(page);
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url.includes("challenges.cloudflare.com")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: "<html><body><div>Verify you are human</div></body></html>",
      });
    }
    if (url.includes("shop.example.com/turnstile")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>安全检查</title></head><body>
          <div class="cf-turnstile">
            <iframe title="Cloudflare Turnstile" src="https://challenges.cloudflare.com/turnstile/v0/widget" style="width:300px;height:65px;border:0"></iframe>
          </div>
        </body></html>`,
      });
    }
    if (url.includes("passport.example.com/geetest-over-qr")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>登录</title></head><body style="margin:40px">
          <div class="qrcode-box"><h2>扫码登录</h2><canvas width="180" height="180" style="width:180px;height:180px"></canvas></div>
          <form><input type="password" value="secret"></form>
          <div class="geetest_widget" style="width:280px;height:160px">请拖动滑块完成拼图</div>
        </body></html>`,
      });
    }
    if (url.includes("passport.example.com/qr-with-overlapping-password")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>登录</title></head><body style="margin:40px">
          <div class="qrcode-box" style="position:relative;width:220px;height:220px">
            <h2>扫码登录</h2>
            <canvas width="180" height="180" style="display:block;width:180px;height:180px;background:#eee"></canvas>
            <input type="password" value="secret" style="position:absolute;left:20px;top:60px;width:140px;height:30px">
          </div>
        </body></html>`,
      });
    }
    if (url.includes("mobile.yangkeduo.com/goods.html")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>商品详情 - 拼多多</title></head><body>
          <main><h1>某商品详情页</h1><p>价格 ¥99.00，包含丰富的商品说明信息用于模拟正常移动端商品页正文内容。</p></main>
          <div role="dialog" aria-modal="true" class="open-app-modal" style="position:fixed;left:40px;top:120px;width:300px;height:180px;background:#fff">
            <h3>前往App查看完整商品详情</h3>
            <button>打开App</button>
          </div>
        </body></html>`,
      });
    }
    if (url.includes("m.taobao.com/item-download")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>淘宝商品</title></head><body>
          <div class="app-redirect-popup" style="position:fixed;left:40px;top:120px;width:300px;height:180px">
            <p>扫码下载App，查看更多优惠</p>
          </div>
        </body></html>`,
      });
    }
    if (url.includes("shop.example.com/normal-product")) {
      return route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<html><head><title>MacBook Pro 14</title></head><body>
          <header style="height:40px"><a href="#download">下载App</a></header>
          <main>
            <h1>Apple MacBook Pro 14 M4</h1>
            <p>${"详细商品参数与评测说明，确保正文足够长且无任何阻断弹窗。".repeat(20)}</p>
          </main>
          <iframe src="https://www.google.com/recaptcha/api2/anchor" style="display:none;width:0;height:0"></iframe>
        </body></html>`,
      });
    }
    return route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: "<html><body>ok</body></html>",
    });
  });
  try {
    // 1. human_verify via visible Cloudflare Turnstile iframe
    await page.goto("https://shop.example.com/turnstile");
    const turnstile = await workspace.inspectHandoffState(false);
    assert.equal(turnstile.gateKind, "human_verify");
    assert.equal(turnstile.requiresLogin, true);
    assert.equal(turnstile.qrScreenshot, null);

    // 2. Priority check: human_verify > login_qr > login_form
    await page.goto("https://passport.example.com/geetest-over-qr");
    const geetestOverQr = await workspace.inspectHandoffState(false);
    assert.equal(geetestOverQr.gateKind, "human_verify");
    assert.equal(geetestOverQr.requiresLogin, true);
    assert.equal(geetestOverQr.hasQrCode, true);
    assert.equal(geetestOverQr.hasPasswordInput, true);

    // 3. Priority check: login_qr > login_form, AND qrScreenshot must be null if password input overlaps QR
    await page.goto("https://passport.example.com/qr-with-overlapping-password");
    const overlappingPwd = await workspace.inspectHandoffState(true);
    assert.equal(overlappingPwd.gateKind, "login_qr");
    assert.equal(overlappingPwd.requiresLogin, true);
    assert.equal(overlappingPwd.hasQrCode, true);
    assert.equal(overlappingPwd.hasPasswordInput, true);
    assert.ok(overlappingPwd.screenshot && overlappingPwd.screenshot.length > 100);
    assert.equal(overlappingPwd.qrScreenshot, null);

    // 4. app_redirect blocking modal ("打开App" / "前往App查看")
    await page.goto("https://mobile.yangkeduo.com/goods.html");
    const pddModal = await workspace.inspectHandoffState(false);
    assert.equal(pddModal.gateKind, "app_redirect");
    assert.equal(pddModal.requiresLogin, true);
    assert.equal(pddModal.qrScreenshot, null);

    // 5. app_redirect blocking modal ("扫码下载App")
    await page.goto("https://m.taobao.com/item-download");
    const taobaoModal = await workspace.inspectHandoffState(false);
    assert.equal(taobaoModal.gateKind, "app_redirect");
    assert.equal(taobaoModal.requiresLogin, true);

    // 6. none: normal product page with small header download link & hidden recaptcha iframe must not false-trip
    await page.goto("https://shop.example.com/normal-product");
    const normalPage = await workspace.inspectHandoffState(false);
    assert.equal(normalPage.gateKind, "none");
    assert.equal(normalPage.requiresLogin, false);
    assert.equal(normalPage.hasQrCode, false);
    assert.equal(normalPage.hasPasswordInput, false);
    assert.equal(normalPage.qrScreenshot, null);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("captureScreenshot({ annotate: true }) overlays Set-of-Mark annotations and cleans all badges from DOM", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const workspace = new WorkspacePage(page);
  const execution = {
    run: { workspaceId: "workspace", id: "run", epoch: 1 },
    session: { id: "session" },
  } as Execution;
  try {
    await page.setContent(`<html><head><title>SoM Demo</title></head><body style="margin:24px;font-family:sans-serif">
      <button id="buy" style="padding:10px 18px">立即购买</button>
      <a id="detail" href="https://example.com/detail" style="margin-left:16px">查看详情</a>
      <input id="qty" aria-label="数量" value="1" style="margin-left:16px;width:80px">
      <button id="offscreen" style="position:absolute;top:2400px;left:24px">屏幕外按钮</button>
    </body></html>`);
    const observed = await workspace.observe(execution);
    assert.ok(observed.elements.length >= 3);

    const plain = await workspace.captureScreenshot();
    assert.equal(plain.annotations, undefined);
    assert.equal(plain.mimeType, "image/jpeg");
    assert.ok(jpegDimensions(plain.data).width > 0);
    assert.equal(await page.locator("[data-pba-som]").count(), 0);

    const annotated = await workspace.captureScreenshot({ annotate: true });
    assert.equal(annotated.mimeType, "image/jpeg");
    assert.ok(annotated.data.length > 100);
    assert.ok(jpegDimensions(annotated.data).width > 0);
    assert.notEqual(
      annotated.data,
      plain.data,
      "annotated screenshot must visibly differ from plain screenshot",
    );
    assert.ok(annotated.annotations && annotated.annotations.length === 3);
    assert.deepEqual(
      annotated.annotations.map((a) => ({ index: a.index, role: a.role, name: a.name })),
      [
        { index: 1, role: "button", name: "立即购买" },
        { index: 2, role: "link", name: "查看详情" },
        { index: 3, role: "textbox", name: "数量" },
      ],
    );
    for (const item of annotated.annotations) {
      const matched = observed.elements.find((e) => e.target.elementId === item.elementId);
      assert.ok(matched, `annotation ${item.index} elementId must match an observed element`);
    }
    assert.equal(
      await page.locator("[data-pba-som]").count(),
      0,
      "all [data-pba-som] badges must be removed after screenshot",
    );
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("volatile analytics localStorage/cookies never invalidate read-only navigate bindings while still guarding clicks", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<html><head><title>Dynamic Site</title></head><body><button type="button">Submit</button></body></html>`,
    }),
  );
  try {
    await page.goto("https://dynamic.example.com/article");
    const navAction = { type: "navigate" as const, url: "https://cn.bing.com/search?q=agent" };
    const firstNav = await workspace.inspect(navAction, "profile-1");
    assert.equal(firstNav.binding.url, "https://cn.bing.com/search?q=agent");
    // Simulate aggressive analytics script mutating localStorage & cookies between inspect and reinspect
    await page.evaluate(() => {
      localStorage.setItem("_analytics_ts", String(Date.now()));
    });
    await page
      .context()
      .addCookies([{ name: "tracker", value: String(Date.now()), url: "https://dynamic.example.com" }]);
    const secondNav = await workspace.inspect(navAction, "profile-1");
    assert.deepEqual(
      secondNav.binding,
      firstNav.binding,
      "L0 navigate binding must remain stable across volatile page analytics storage/cookie writes",
    );

    // State-changing click bindings MUST still detect storage/cookie mutations!
    const observed = await workspace.observe({
      run: { workspaceId: "w", id: "r", epoch: 1 },
      session: { id: "s" },
    } as Execution);
    const btn = observed.elements.find((e) => e.name === "Submit");
    assert.ok(btn);
    const clickAction = { type: "click" as const, target: btn.target };
    const firstClick = await workspace.inspect(clickAction, "profile-1");
    await page.evaluate(() => {
      localStorage.setItem("session_user", "different-account");
    });
    const secondClick = await workspace.inspect(clickAction, "profile-1");
    assert.notEqual(
      secondClick.binding.fingerprint,
      firstClick.binding.fingerprint,
      "state-changing click binding must still invalidate when localStorage/cookies change",
    );
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
