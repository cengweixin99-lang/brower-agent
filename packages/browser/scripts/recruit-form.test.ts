import assert from "node:assert/strict";
import { test } from "node:test";
import type { Execution } from "@pba/contracts/workbench";
import { workbenchPermission } from "../../policy/src/workbench.ts";
import { controlValue } from "../src/forms.ts";
import { chromium, WorkspacePage } from "../src/workbench.ts";

test("Tencent custom selectors click actual options, verify all fields and exclude lookalikes", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const execution = {
    run: { id: "run", workspaceId: "workspace", epoch: 1 },
    session: { id: "session" },
  } as Execution;
  const html = `<style>.select-left,.select-right,.education-required{cursor:pointer}ul{display:none}</style>
    <div class="create-empirical"><div class="resume-module-left"><p class="text"><span>开始时间</span></p>
    <div class="select-wrapper"><div class="select-left">年</div><ul><li>2021</li><li>2022</li></ul></div>
    <div class="select-wrapper"><div class="select-right">月</div><ul><li>07</li></ul></div></div></div>
    <div class="create-education"><div class="education-select" style="position:relative;width:200px"><div class="education-required" style="width:200px;height:30px">选择学历</div><ul><li>本科</li></ul><div style="position:absolute;top:0;left:80px;width:40px;height:30px;z-index:2;background:white" onclick="document.body.dataset.overlayClicked='yes'">客服</div></div></div>
    <div class="resume-module-left"><p class="text"><span>当前居住国家/地区</span></p><div class="country-select"><input class="country-input"><ul><li>中国内地</li></ul></div></div>
    <label role="radio" style="position:relative"><input type="radio" name="travel" aria-hidden="true" style="opacity:0;position:absolute;pointer-events:none">否</label>
    <script>for(const ul of document.querySelectorAll('ul')){const trigger=ul.previousElementSibling;trigger.onclick=()=>ul.style.display='block';for(const li of ul.children)li.onclick=()=>{if(trigger.tagName==='INPUT')trigger.value=li.textContent;else trigger.textContent=li.textContent;ul.style.display='none';document.body.dataset.selections=String(Number(document.body.dataset.selections||0)+1);};}</script>`;
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
  try {
    await page.goto("https://careers.tencent.com/resume.html");
    const fields = [
      { field: "工作经历1 开始时间年", value: "2021" },
      { field: "工作经历1 开始时间月", value: "07" },
      { field: "教育经历1 学历", value: "本科" },
      { field: "当前居住国家/地区", value: "中国内地" },
      { field: "否", value: true },
    ];
    workspace.formPlan = { url: page.url(), fields };
    for (const field of fields) {
      const observed = await workspace.observe(execution);
      const target = observed.elements.find((e) => e.name === field.field)?.target;
      assert.ok(target, field.field);
      const action =
        typeof field.value === "boolean"
          ? { type: "set_checked" as const, target, checked: field.value }
          : { type: "select_option" as const, target, text: field.value };
      const facts = (await workspace.inspect(action, "profile")).facts;
      assert.equal(workbenchPermission(facts, false).decision, "allow");
      await workspace.perform(action, async () => {});
    }
    await workspace.observe(execution);
    const result = JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {}));
    assert.equal(result.complete, true, JSON.stringify(result));
    assert.equal(await page.locator("body").getAttribute("data-selections"), "4");
    assert.equal(await page.locator("body").getAttribute("data-overlay-clicked"), null);
    const target = workspace.currentPage?.elements.find((e) => e.name === "工作经历1 开始时间年")?.target;
    assert.ok(target);
    await workspace.perform({ type: "select_option", target, text: "2021" }, async () => {});
    assert.equal(
      await page.locator("body").getAttribute("data-selections"),
      "4",
      "verified selection is not repeated",
    );
    await page.locator(".create-empirical").evaluate((node) => node.setAttribute("data-autosave", "true"));
    const risky = (await workspace.observe(execution)).elements.find(
      (e) => e.name === "工作经历1 开始时间年",
    );
    assert.ok(risky);
    assert.equal(
      workbenchPermission(
        (await workspace.inspect({ type: "select_option", target: risky.target, text: "2022" }, "profile"))
          .facts,
        false,
      ).decision,
      "confirm",
    );
    await page.goto("https://example.com/resume.html");
    assert.ok(!(await workspace.observe(execution)).elements.some((e) => e.control?.kind === "site_select"));
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("Tencent visible site validation rejects matching values until the field is corrected", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const execution = {
    run: { id: "run", workspaceId: "workspace", epoch: 1 },
    session: { id: "session" },
  } as Execution;
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `
    <div class="telephone resume-module"><p class="text"><span>手机号码</span><span class="error-msg" style="display:none">手机号格式错误</span></p><input class="telephone-input"></div>
    <script>document.querySelector('input').oninput=e=>{document.querySelector('.error-msg').style.display=e.target.value.length===11?'none':'inline';};</script>`,
    }),
  );
  try {
    await page.goto("https://careers.tencent.com/resume.html");
    const target = (await workspace.observe(execution)).elements.find((e) => e.name === "手机号码")?.target;
    assert.ok(target);
    workspace.formPlan = { url: page.url(), fields: [{ field: "手机号码", value: "2025550123" }] };
    assert.match(
      await workspace.perform({ type: "fill", target, text: "2025550123" }, async () => {}),
      /field_unverified/,
    );
    const observed = await workspace.observe(execution);
    const phone = observed.elements.find((e) => e.name === "手机号码");
    assert.equal(phone?.control?.validationError, "手机号格式错误");
    assert.equal(phone?.value, null);
    const rejected = JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {}));
    assert.equal(rejected.complete, false);
    assert.equal(rejected.fields[0].reason, "site_validation_error");
    assert.ok(phone);
    workspace.formPlan.fields[0] = { field: "手机号码", value: "13800000000" };
    await workspace.perform({ type: "fill", target: phone.target, text: "13800000000" }, async () => {});
    await workspace.observe(execution);
    assert.equal(JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})).complete, true);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("Tencent filtered dial code and covered city input use real option clicks", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  const execution = {
    run: { id: "run", workspaceId: "workspace", epoch: 1 },
    session: { id: "session" },
  } as Execution;
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `
    <div class="telephone-select"><input class="telephone-region" value="+86"><ul style="display:none;max-height:100px;overflow:auto"><li>+86</li></ul></div>
    <div class="expect-Work-Cities-select"><div class="el-select" style="position:relative;width:200px;height:30px">
    <input class="el-input__inner" readonly style="width:200px;height:30px">
    <input class="el-select__input" style="position:absolute;inset:0;width:200px;height:30px"></div></div>
    <div class="country-select-popper" style="display:none"><ul><li>深圳</li></ul></div>
    <script>
    const phone=document.querySelector('.telephone-region'),ul=phone.nextElementSibling;
    phone.onclick=()=>ul.style.display=ul.style.display==='block'?'none':'block';
    phone.oninput=()=>{ul.innerHTML=phone.value?'<li>'+phone.value+'</li>':Array.from({length:80},(_,i)=>'<li>+'+(i+20)+'</li>').join('')+'<li>+1</li>';};
    ul.onclick=e=>{const value=e.target.textContent;setTimeout(()=>{phone.value=value;ul.style.display='none';},100);};
    const city=document.querySelector('.el-select'),popup=document.querySelector('.country-select-popper');
    city.onclick=()=>popup.style.display='block';
    popup.onclick=()=>{const tag=document.createElement('span');tag.className='el-select__tags-text';tag.textContent='深圳';city.append(tag);popup.style.display='none';};
    </script>`,
    }),
  );
  try {
    await page.goto("https://careers.tencent.com/resume.html");
    await page.locator(".telephone-region").click();
    workspace.formPlan = {
      url: page.url(),
      fields: [
        { field: "手机国家区号", value: "+1" },
        { field: "期望工作城市", value: "深圳" },
      ],
    };
    for (const field of workspace.formPlan.fields) {
      const target = (await workspace.observe(execution)).elements.find(
        (e) => e.name === field.field,
      )?.target;
      assert.ok(target);
      assert.equal(
        await workspace.perform({ type: "select_option", target, text: String(field.value) }, async () => {}),
        field.value,
      );
    }
    await workspace.observe(execution);
    assert.equal(JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})).complete, true);
    await page.locator(".telephone-region").click();
    const phoneTarget = (await workspace.observe(execution)).elements.find(
      (e) => e.name === "手机国家区号",
    )?.target;
    assert.ok(phoneTarget);
    await page.evaluate(() => {
      const blocker = document.createElement("div");
      blocker.id = "fixture-blocker";
      blocker.style.cssText = "position:fixed;inset:0;z-index:10000;background:white";
      document.body.append(blocker);
    });
    assert.match(
      await workspace.perform({ type: "select_option", target: phoneTarget, text: "+86" }, async () => {}),
      /option click was NOT dispatched/,
    );
    assert.equal(await page.locator(".telephone-region").inputValue(), "+1");
    await page.locator("#fixture-blocker").evaluate((node) => node.remove());
    await page.locator(".telephone-region").fill("+1");
    assert.equal(
      (await page.locator(".telephone-region").evaluate(controlValue)).committed,
      false,
      "open filter text is not a committed option",
    );
    await workspace.observe(execution);
    assert.equal(
      JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})).complete,
      false,
    );
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
