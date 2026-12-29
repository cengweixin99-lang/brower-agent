import assert from "node:assert/strict";
import { test } from "node:test";
import type { BrowserAction, Execution } from "@pba/contracts/workbench";
import { workbenchPermission } from "../../policy/src/workbench.ts";
import { chromium, WorkspacePage } from "../src/workbench.ts";

const execution = {
  run: { workspaceId: "workspace", id: "run", epoch: 1 },
  session: { id: "session" },
} as Execution;

test("typed form controls, duplicate writes and live manifest verification", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  try {
    await page.setContent(
      `<form><label>Name<input id="name"></label><label>Email<input id="email" type="email"></label><label>Country<select id="country" required><option value="">Choose</option><option>Portugal</option></select></label><label>Remote<input id="remote" type="radio" name="arrangement"></label><label>Travel<input id="travel" type="checkbox"></label><label>Start<input id="start" type="date"></label><label>Years<input id="years" type="number" min="0"></label><button>Submit application</button></form><script>window.writes=0;document.addEventListener('input',()=>window.writes++);</script>`,
    );
    const target = async (key: string) => {
      const field = (await workspace.observe(execution)).elements.find((e) => e.control?.key === key);
      assert.ok(field, key);
      return field.target;
    };
    const act = async (action: BrowserAction) => {
      const inspected = await workspace.inspect(action, "profile");
      assert.equal(workbenchPermission(inspected.facts, false).decision, "allow");
      return workspace.perform(action, async () => {});
    };
    const bad = { type: "fill" as const, target: await target("country"), text: "Portugal" };
    await assert.rejects(workspace.inspect(bad, "profile"), /unsupported_control_action:select/);
    for (const [key, text] of [
      ["name", "Example"],
      ["email", "test@example.com"],
      ["start", "2027-01-15"],
      ["years", "5"],
    ]) {
      assert.ok(key && text);
      await act({ type: "fill", target: await target(key), text });
    }
    await act({ type: "select_option", target: await target("country"), text: "Portugal" });
    await act({ type: "set_checked", target: await target("remote"), checked: true });
    await act({ type: "set_checked", target: await target("travel"), checked: true });
    const writes = await page.evaluate("window.writes");
    await act({ type: "fill", target: await target("name"), text: "Example" });
    await act({ type: "set_checked", target: await target("travel"), checked: true });
    await act({ type: "select_option", target: await target("country"), text: "Portugal" });
    assert.equal(await page.evaluate("window.writes"), writes, "no duplicate input event");
    let state = await workspace.observe(execution);
    assert.equal(state.elements.filter((e) => e.value !== null).length, 7);
    workspace.formPlan = {
      url: page.url(),
      fields: [
        { field: "name", value: "Example" },
        { field: "email", value: "test@example.com" },
        { field: "country", value: "Portugal" },
        { field: "remote", value: true },
        { field: "travel", value: true },
        { field: "start", value: "2027-01-15" },
        { field: "years", value: "5" },
      ],
    };
    assert.equal(JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})).complete, true);
    await page
      .locator("#name")
      .evaluate((n) => n.insertAdjacentHTML("beforebegin", '<button type="button">New control</button>'));
    state = await workspace.observe(execution);
    assert.equal(state.elements.find((e) => e.control?.key === "name")?.value, "Example");
    await page.locator("#name").fill("changed by page");
    await workspace.observe(execution);
    assert.equal(
      JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})).complete,
      false,
    );
    assert.equal(
      (await workspace.observe(execution)).elements.find((e) => e.control?.key === "email")?.value,
      "test@example.com",
      "other verified fields retained",
    );
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("combobox search is not selection; exact visible option commits and verifies", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  try {
    await page.setContent(
      `<div class="select__control"><span class="select__single-value"></span><label>City<input id="city" role="combobox" aria-controls="choices" aria-expanded="false"></label></div><div id="choices" role="listbox" hidden><div role="option" id="choice">New York, NY, United States</div></div><script>document.querySelector('#city').addEventListener('click',()=>{document.querySelector('#city').setAttribute('aria-expanded','true');document.querySelector('#choices').hidden=false;});document.querySelector('#choice').addEventListener('click',()=>{document.querySelector('.select__single-value').textContent='New York, NY, United States';document.querySelector('#city').value='';document.querySelector('#choices').remove();});</script>`,
    );
    const target = async () => {
      const field = (await workspace.observe(execution)).elements.find((e) => e.control?.key === "city");
      assert.ok(field);
      return field.target;
    };
    workspace.formPlan = { url: page.url(), fields: [{ field: "city", value: "New York" }] };
    assert.deepEqual(
      (await workspace.observe(execution)).elements.find((e) => e.control?.key === "city")?.control?.options,
      [],
    );
    await workspace.perform({ type: "fill", target: await target(), text: "New York" }, async () => {});
    assert.equal(await page.locator("#city").getAttribute("aria-expanded"), "true");
    await workspace.observe(execution);
    assert.equal(
      JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})).complete,
      false,
    );
    await assert.rejects(
      workspace.perform({ type: "select_option", target: await target(), text: "Unknown" }, async () => {
        throw new Error("must not dispatch");
      }),
      /combobox_options_missing/,
    );
    await workspace.perform(
      { type: "select_option", target: await target(), text: "New York, NY, United States" },
      async () => {},
    );
    await workspace.observe(execution);
    assert.equal(JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {})).complete, true);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("Greenhouse country uses selected ISO flag; formatted phone verifies without rewriting", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  await page.route("**/*", (route) =>
    route.fulfill({
      body: '<div class="select__control"><div class="select__single-value"><div class="iti__flag iti__us"></div><span>+1</span></div><label>Country<input id="country" role="combobox"></label></div><label>Phone<input id="phone" type="tel" value="(202) 555-0123"></label><script>window.writes=0;document.addEventListener("input",()=>window.writes++);</script>',
      contentType: "text/html",
    }),
  );
  try {
    await page.goto("https://job-boards.greenhouse.io/company/jobs/123");
    workspace.formPlan = {
      url: page.url(),
      fields: [
        { field: "country", value: "United States" },
        { field: "phone", value: "2025550123" },
      ],
    };
    const verify = async () => {
      await workspace.observe(execution);
      return JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {}));
    };
    assert.equal((await verify()).complete, true);
    const phone = workspace.currentPage?.elements.find((e) => e.control?.key === "phone");
    assert.ok(phone);
    await workspace.perform({ type: "fill", target: phone.target, text: "2025550123" }, async () => {});
    assert.equal(await page.evaluate("window.writes"), 0);
    await page.locator("#phone").evaluate((node) => node.setAttribute("aria-invalid", "true"));
    assert.equal((await verify()).fields[1].verified, false, "site validation failure is not complete");
    assert.equal(workspace.currentPage?.elements.find((e) => e.control?.key === "phone")?.value, null);
    await page.locator("#phone").evaluate((node) => node.removeAttribute("aria-invalid"));
    await page.locator(".iti__flag").evaluate((node) => {
      node.setAttribute("class", "iti__flag iti__ca");
    });
    assert.equal((await verify()).fields[0].verified, false, "same +1 dial code is not the same country");
    await page.locator("#phone").fill("(202) 555-0124");
    assert.equal((await verify()).fields[1].verified, false);
    await page.locator("#phone").fill("+1 (202) 555-0123");
    assert.equal((await verify()).fields[1].verified, false, "do not discard different country prefixes");
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("Greenhouse manual-text switch is scoped; submit and lookalike controls require approval", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  await page.route("**/*", (route) =>
    route.fulfill({
      body: '<form><div class="file-upload" role="group"><input type="file" id="resume"><button type="button" data-testid="resume-text">Enter manually</button></div><button type="submit">Submit application</button><button type="button">Enter manually</button><label id="country-label">Country</label><div class="select__control"><input id="country" role="combobox" aria-labelledby="country-label"><button type="button" aria-label="Toggle flyout"></button></div><div class="select__control"><input id="privacy" role="combobox" aria-label="Privacy consent"><button type="button" aria-label="Toggle flyout"></button></div></form>',
      contentType: "text/html",
    }),
  );
  try {
    for (const host of ["job-boards.greenhouse.io", "lookalike.example"]) {
      await page.goto(`https://${host}/company/jobs/123`);
      const buttons = (await workspace.observe(execution)).elements.filter((e) => e.role === "button");
      for (const [i, button] of buttons.entries()) {
        const result = await workspace.inspect({ type: "click", target: button.target }, "profile");
        assert.equal(
          workbenchPermission(result.facts, false).decision,
          host === "job-boards.greenhouse.io" && [0, 3].includes(i) ? "allow" : "confirm",
        );
      }
    }
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("verifyForm disambiguates duplicate labels across multi-form pages via unique written match", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  await page.route("https://multi.example/*", (route) =>
    route.fulfill({
      body: `<main>
        <form id="demo-1"><label>Activity name<input id="f1-name"></label></form>
        <form id="demo-2"><label>Activity name<input id="f2-name"></label></form>
      </main>`,
      contentType: "text/html",
    }),
  );
  try {
    await page.goto("https://multi.example/form");
    workspace.formPlan = {
      url: page.url(),
      fields: [{ field: "Activity name", value: "Nebula Event" }],
    };
    const obsBefore = await workspace.observe(execution);
    const before = JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {}));
    assert.equal(before.complete, false);
    assert.equal(before.fields[0].reason, "ambiguous");

    const first = obsBefore.elements.find((e) => e.control?.key === "f1-name");
    assert.ok(first);
    await workspace.perform({ type: "fill", target: first.target, text: "Nebula Event" }, async () => {});
    await workspace.observe(execution);
    const after = JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {}));
    assert.equal(after.complete, true);
    assert.equal(after.fields[0].verified, true);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});

test("custom div[role=combobox] with portaled dropdown selects atomically without L2 approval stalls and verifies", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  try {
    await page.setContent(
      `<form>
        <div class="ud__form-item">
          <div class="ud__form-item-label">* 意向城市</div>
          <div role="combobox" class="ud__select" tabindex="0">
            <span class="ud__select-placeholder">请选择意向城市</span>
            <span class="ud__select-view-value" hidden></span>
            <input class="ud__select-search" type="text">
          </div>
        </div>
        <button type="button" id="consent-btn">我已阅读并同意隐私政策</button>
        <button type="submit" id="submit-btn">提交简历</button>
      </form>
      <div class="ud__select-dropdown" hidden>
        <ul>
          <li class="ud__select-option">北京</li>
          <li class="ud__select-option">上海</li>
        </ul>
      </div>
      <script>
        const box = document.querySelector('.ud__select');
        const dropdown = document.querySelector('.ud__select-dropdown');
        const placeholder = document.querySelector('.ud__select-placeholder');
        const valueEl = document.querySelector('.ud__select-view-value');
        const search = document.querySelector('.ud__select-search');
        box.addEventListener('click', () => {
          dropdown.hidden = false;
          box.setAttribute('aria-expanded', 'true');
        });
        search.addEventListener('input', () => {
          const q = search.value.trim();
          for (const li of dropdown.querySelectorAll('li')) {
            li.hidden = !!q && !li.textContent.includes(q);
          }
        });
        for (const li of dropdown.querySelectorAll('li')) {
          li.addEventListener('click', () => {
            valueEl.textContent = li.textContent.trim();
            valueEl.hidden = false;
            placeholder.hidden = true;
            search.value = '';
            dropdown.hidden = true;
            box.setAttribute('aria-expanded', 'false');
          });
        }
      </script>`,
    );
    const obs = await workspace.observe(execution);
    const combobox = obs.elements.find((e) => e.role === "combobox");
    assert.ok(combobox, "custom div[role=combobox] must be observed");
    assert.equal(combobox.control?.kind, "combobox");
    assert.equal(combobox.control?.label, "意向城市");
    assert.equal(combobox.control?.valueState, "empty");
    assert.deepEqual(combobox.control?.actions, ["select_option"]);

    // Combobox select_option and click must be L1 allow (no focus-stealing L2 approval pause).
    const selectInspected = await workspace.inspect(
      { type: "select_option", target: combobox.target, text: "上海" },
      "profile",
    );
    assert.equal(workbenchPermission(selectInspected.facts, false).decision, "allow");
    const clickInspected = await workspace.inspect({ type: "click", target: combobox.target }, "profile");
    assert.equal(workbenchPermission(clickInspected.facts, false).decision, "allow");

    // Privacy consent & submit buttons must remain L2 confirm.
    const consentBtn = obs.elements.find((e) => e.name.includes("同意隐私"));
    const submitBtn = obs.elements.find((e) => e.name === "提交简历");
    assert.ok(consentBtn && submitBtn);
    assert.equal(
      workbenchPermission(
        (await workspace.inspect({ type: "click", target: consentBtn.target }, "profile")).facts,
        false,
      ).decision,
      "confirm",
    );
    assert.equal(
      workbenchPermission(
        (await workspace.inspect({ type: "click", target: submitBtn.target }, "profile")).facts,
        false,
      ).decision,
      "confirm",
    );

    // Single atomic select_option opens portal, picks 上海, commits, and passes verify_form.
    workspace.formPlan = { url: page.url(), fields: [{ field: "意向城市", value: "上海" }] };
    const selected = await workspace.perform(
      { type: "select_option", target: combobox.target, text: "上海" },
      async () => {},
    );
    assert.equal(selected, "上海");
    await workspace.observe(execution);
    const verified = JSON.parse(await workspace.perform({ type: "verify_form" }, async () => {}));
    assert.equal(verified.complete, true, JSON.stringify(verified));
    assert.equal(verified.fields[0].verified, true);
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
