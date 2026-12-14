import assert from "node:assert/strict";
import { test } from "node:test";
import { workbenchPermission } from "../../policy/src/workbench.ts";
import { chromium, WorkspacePage } from "../src/workbench.ts";

const html = `<input aria-label="Search"><div id="idCont"><div id="id_h"><div id="id_qrcode_popup_positioner"><div id="id_qrcode_popup_container"><span>扫码下载 微软必应手机版</span><img class="id_qrcode_close" title="关闭" style="width:20px;height:20px;cursor:pointer"></div></div></div></div>`;

test("named image close is observable; only recognized Bing promotion dismissal is allowed and separately dispatched", async () => {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const page = await browser.newPage();
  const workspace = new WorkspacePage(page);
  try {
    await page.route("**/*", (route) =>
      route.fulfill({ contentType: "text/html; charset=utf-8", body: html }),
    );
    const capture = async () => {
      const { snapshot } = await workspace.observations.capture({
        workspaceId: "test",
        runId: "run",
        sessionId: "session",
        executionEpoch: 1,
      });
      const p = snapshot.observation;
      const close = p.elements.find(
        (element) => element.name === "关闭" || element.name === "关闭必应手机版下载推广浮层",
      );
      assert.ok(close, JSON.stringify(p.elements));
      return {
        observationId: p.observationId,
        documentId: p.documentId,
        frameId: close.frameId,
        elementId: close.elementId,
      };
    };
    for (const variant of [
      "valid",
      "other-host",
      "login",
      "form",
      "link",
      "sensitive",
      "other-path",
    ] as const) {
      await page.goto(
        variant === "other-host"
          ? "https://example.com/"
          : variant === "other-path"
            ? "https://cn.bing.com/account"
            : "https://cn.bing.com/",
      );
      await page.evaluate((variant) => {
        const popup = document.querySelector("#id_qrcode_popup_container");
        const close = popup?.querySelector("img");
        if (!popup || !close) throw new Error("missing fixture");
        if (variant === "login") popup.append("登录");
        if (variant === "form") popup.append(document.createElement("input"));
        if (variant === "link") {
          const a = document.createElement("a");
          a.href = "/download";
          close.replaceWith(a);
          a.append(close);
        }
        if (variant === "sensitive") {
          popup.setAttribute("role", "dialog");
          popup.setAttribute("aria-label", "支付");
        }
        close.addEventListener("click", () => {
          popup.setAttribute("hidden", "");
        });
      }, variant);
      const target = await capture();
      const action = { type: "click" as const, target };
      const inspected = await workspace.inspect(action, "profile");
      const decision = workbenchPermission(inspected.facts, false);
      assert.equal(decision.decision === "allow", variant === "valid", variant);
      if (variant === "valid") {
        let dispatched = 0;
        assert.equal(
          await workspace.perform(action, async () => {
            dispatched++;
          }),
          "click_delivered",
        );
        assert.equal(dispatched, 1);
        assert.equal(await page.locator("#id_qrcode_popup_container").isVisible(), false);
        await assert.rejects(workspace.inspect(action, "profile"), /stale_observation/);
      }
    }
  } finally {
    await workspace.observations.dispose();
    await browser.close();
  }
});
