import assert from "node:assert/strict";
import { test } from "node:test";
import type { Execution } from "@pba/contracts/workbench";
import { captureAriaSnapshot } from "../src/a11y.ts";
import { PageObservations } from "../src/observations.ts";
import { chromium, WorkspacePage } from "../src/workbench.ts";

const identity = { workspaceId: "ws", runId: "run", sessionId: "session", executionEpoch: 1 };
const execution = {
  run: { id: "run", workspaceId: "ws", epoch: 1 },
  session: { id: "session" },
} as Execution;

test("PageObservations.capture skips PNG screenshot by default and captures when includeScreenshot is true", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const observations = new PageObservations(page, "tab-1", true);
  try {
    await page.setContent("<main><h1>测试页</h1><button>确定</button></main>");
    let screenshotCalls = 0;
    const origScreenshot = page.screenshot.bind(page);
    page.screenshot = (async (...args: Parameters<typeof origScreenshot>) => {
      screenshotCalls++;
      return origScreenshot(...args);
    }) as typeof page.screenshot;

    const fast = await observations.capture(identity);
    assert.equal(screenshotCalls, 0, "default capture must not take a wasted PNG screenshot");
    assert.equal(fast.screenshot, null);
    assert.equal(fast.snapshot.observation.screenshotArtifactId, null);

    const withShot = await observations.capture(identity, { includeScreenshot: true });
    assert.equal(screenshotCalls, 1, "opt-in capture must take screenshot");
    assert.ok(withShot.screenshot && withShot.screenshot.byteLength > 100);
    assert.ok(withShot.snapshot.observation.screenshotArtifactId);
  } finally {
    await observations.dispose();
    await browser.close();
  }
});

test("Hybrid ARIA + DOM fusion populates ARIA states, dialog/listitem sectionPath, duplicate button disambiguation, and semanticTree", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const html = `
    <main>
      <h1>个人简历</h1>
      <section aria-label="工作经历列表">
        <ul>
          <li>
            <h3>腾讯科技</h3>
            <button type="button">编辑</button>
          </li>
          <li>
            <h3>字节跳动</h3>
            <button type="button">编辑</button>
          </li>
        </ul>
      </section>
      <button id="acc" type="button" aria-expanded="false">更多选项</button>
      <label><input id="agree" type="checkbox"> 接收职位推荐</label>
      <div role="dialog" aria-label="新增工作经历">
        <h2>新增工作经历</h2>
        <label>公司名称 <input id="company" required></label>
        <div class="arco-form-item">
          <label class="arco-form-label">期望城市</label>
          <div role="combobox" class="arco-select-view" aria-expanded="false" tabindex="0">请选择</div>
        </div>
        <label>上传简历 <input id="resume" type="file" accept=".pdf"></label>
        <label>密码 <input id="pwd" type="password"></label>
        <button type="button">保存草稿</button>
      </div>
    </main>
    <script>
      document.getElementById('acc').onclick = (e) => {
        const next = e.target.getAttribute('aria-expanded') !== 'true';
        e.target.setAttribute('aria-expanded', String(next));
      };
    </script>`;

  try {
    await page.setContent(html);
    const observed = await workspace.observe(execution);

    // 1. Structural semanticTree populated
    assert.ok(observed.semanticTree, "semanticTree should be populated");
    assert.match(observed.semanticTree, /个人简历/);
    assert.match(observed.semanticTree, /dialog: 新增工作经历/);

    // 2. Duplicate "编辑" buttons in distinct list items preserve distinct sectionPath & ariaRef
    const editButtons = observed.elements.filter((el) => el.role === "button" && el.name === "编辑");
    assert.equal(editButtons.length, 2);
    assert.ok(editButtons[0]?.a11y?.sectionPath?.some((s) => s.includes("腾讯科技")));
    assert.ok(editButtons[1]?.a11y?.sectionPath?.some((s) => s.includes("字节跳动")));
    if (editButtons[0]?.a11y?.ariaRef && editButtons[1]?.a11y?.ariaRef) {
      assert.notEqual(editButtons[0].a11y.ariaRef, editButtons[1].a11y.ariaRef);
    }

    // 3. Accordion expanded state transitions false -> true
    const accBefore = observed.elements.find((el) => el.name === "更多选项");
    assert.equal(accBefore?.a11y?.expanded, false);
    await page.locator("#acc").click();
    const observedAfter = await workspace.observe(execution);
    const accAfter = observedAfter.elements.find((el) => el.name === "更多选项");
    assert.equal(accAfter?.a11y?.expanded, true);

    // 4. Checkbox checked state transitions false -> true
    const cbBefore = observedAfter.elements.find((el) => el.control?.kind === "checkbox");
    assert.equal(cbBefore?.a11y?.checked, false);
    await page.locator("#agree").check();
    const observedChecked = await workspace.observe(execution);
    const cbAfter = observedChecked.elements.find((el) => el.control?.kind === "checkbox");
    assert.equal(cbAfter?.a11y?.checked, true);

    // 5. Dialog ancestry + Chinese SPA custom combobox + file input preserved; secret password excluded from control
    const company = observedChecked.elements.find((el) => el.control?.key === "company");
    assert.ok(company);
    assert.equal(company.control?.required, true);
    assert.ok(company.a11y?.sectionPath?.some((s) => s.includes("dialog: 新增工作经历")));

    const combobox = observedChecked.elements.find((el) => el.control?.kind === "combobox");
    assert.ok(combobox, "Arco-style custom combobox must be retained");
    assert.equal(combobox.a11y?.expanded, false);

    const fileInput = observedChecked.elements.find((el) => el.control?.kind === "file");
    assert.ok(fileInput, "file input must be retained");
    assert.equal(fileInput.control?.file?.accept, ".pdf");

    const passwordInput = observedChecked.elements.find((el) => el.name.includes("密码"));
    assert.equal(passwordInput?.control, undefined, "secret password field must never expose FormControl");
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("Batched observe scales cleanly on a 60-field form and degrades gracefully when ariaSnapshotJSON fails", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const fieldsHtml = Array.from(
    { length: 60 },
    (_, i) =>
      `<div class="field"><label>字段 ${i + 1} <input id="f${i + 1}" name="field_${i + 1}" type="text"></label></div>`,
  ).join("");
  try {
    await page.setContent(
      `<main><form aria-label="大型表单">${fieldsHtml}<button id="toggle" type="button" aria-expanded="false">展开</button></form></main>`,
    );

    const t0 = performance.now();
    const normal = await workspace.observe(execution);
    const elapsedMs = performance.now() - t0;
    const textControls = normal.elements.filter((el) => el.control?.kind === "text");
    assert.equal(textControls.length, 60);
    assert.ok(elapsedMs < 2000, `batched observe should stay fast, took ${Math.round(elapsedMs)}ms`);

    // Simulate ariaSnapshotJSON failure -> must fall back cleanly to DOM batch a11y + controls
    const origAria = page.ariaSnapshotJSON.bind(page);
    page.ariaSnapshotJSON = (async () => {
      throw new Error("simulated_aria_failure");
    }) as typeof page.ariaSnapshotJSON;
    try {
      const fallback = await workspace.observe(execution);
      assert.equal(fallback.elements.filter((el) => el.control?.kind === "text").length, 60);
      assert.equal(fallback.semanticTree, undefined);
      const toggle = fallback.elements.find((el) => el.name === "展开");
      assert.equal(toggle?.a11y?.expanded, false);
      assert.ok(toggle?.a11y?.sectionPath?.includes("大型表单"));
    } finally {
      page.ariaSnapshotJSON = origAria;
    }
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("captureAriaSnapshot and WorkspacePage.observe never leak cleartext password, OTP, card number, or CVV values", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const secrets = ["SuperSecretPass!99", "849201", "4111222233334444", "987"];
  try {
    await page.setContent(`
      <main>
        <form aria-label="登录与支付">
          <label>登录密码 <input id="pwd" type="password"></label>
          <label>短信验证码 <input id="otp" autocomplete="one-time-code"></label>
          <label>信用卡号 <input id="cc" autocomplete="cc-number"></label>
          <label>CVV <input id="cvv" name="cvv"></label>
          <button type="submit">确认</button>
        </form>
      </main>
    `);
    await page.locator("#pwd").fill(secrets[0] ?? "");
    await page.locator("#otp").fill(secrets[1] ?? "");
    await page.locator("#cc").fill(secrets[2] ?? "");
    await page.locator("#cvv").fill(secrets[3] ?? "");

    const ariaJson = JSON.stringify(await captureAriaSnapshot(page));
    const observedJson = JSON.stringify(await workspace.observe(execution));
    for (const secret of secrets) {
      assert.ok(!ariaJson.includes(secret), `captureAriaSnapshot leaked secret: ${secret}`);
      assert.ok(!observedJson.includes(secret), `observe() leaked secret: ${secret}`);
    }
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
