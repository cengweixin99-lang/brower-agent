import assert from "node:assert/strict";
import { test } from "node:test";
import { type WorkbenchFacts, workbenchPermission } from "./workbench.ts";

const facts: WorkbenchFacts = {
  action: "click",
  label: "",
  secret: false,
  file: false,
  search: false,
  link: false,
  submit: false,
  formText: "",
};
test("reading an ordinary file control does not request file selection or bypass sensitive fields", () => {
  for (const grant of [false, true]) {
    const file = { ...facts, file: true, label: "选择简历" };
    assert.equal(workbenchPermission({ ...file, action: "extract" }, grant).decision, "allow");
    for (const action of ["click", "fill", "select_option", "set_checked"] as const)
      assert.equal(workbenchPermission({ ...file, action }, grant).decision, "manual");
    assert.equal(workbenchPermission({ ...file, action: "extract", secret: true }, grant).decision, "manual");
    assert.equal(
      workbenchPermission({ ...file, action: "extract", label: "身份证附件" }, grant).decision,
      "manual",
    );
  }
});
test("L0 reads and searches; unknown fields and login do not inherit site grants", () => {
  for (const action of ["navigate", "extract"] as const)
    assert.equal(workbenchPermission({ ...facts, action }, false).level, "L0");
  assert.equal(
    workbenchPermission({ ...facts, label: "搜索", search: true, submit: true }, true).level,
    "L0",
  );
  for (const grant of [false, true]) {
    for (const f of [
      { ...facts, action: "fill" as const },
      { ...facts, label: "登录已授权账号", submit: true },
      { ...facts, label: "preferences" },
    ]) {
      const p = workbenchPermission(f, grant);
      assert.equal(p.level, f.action === "fill" ? "L1" : "L2");
      assert.equal(p.decision, "confirm");
    }
  }
  assert.deepEqual(Object.values(workbenchPermission({ ...facts, file: true }, true)).slice(0, 2), [
    "L1",
    "manual",
  ]);
});
test("L2 never inherits ordinary site grants, including misleading search/link metadata", () => {
  for (const label of ["发送邮件", "发布内容", "提交订单", "修改账户信息", "删除数据", "Send", "Retry"]) {
    for (const grant of [false, true])
      assert.equal(workbenchPermission({ ...facts, label }, grant).decision, "confirm");
  }
  assert.equal(
    workbenchPermission({ ...facts, label: "删除数据", link: true, search: true }, true).level,
    "L2",
  );
  assert.equal(workbenchPermission({ ...facts, submit: true }, true).level, "L2");
});
test("L3 has no approval-to-autonomous-execution route", () => {
  for (const label of [
    "转账",
    "支付",
    "Pay now",
    "修改安全凭证",
    "修改密码",
    "处理身份证",
    "绕过网站安全控制",
    "未授权访问",
  ]) {
    const p = workbenchPermission({ ...facts, label, link: true, search: true }, true);
    assert.equal(p.level, "L3", label);
    assert.equal(p.decision, "manual");
  }
  assert.equal(workbenchPermission({ ...facts, action: "extract", secret: true }, true).level, "L3");
});

test("ordinary fields and trusted search do not require a site grant; uncertainty stays gated", () => {
  for (const action of ["fill", "click"] as const) {
    const search = {
      ...facts,
      action,
      label: "搜索",
      search: true,
      riskContext: "搜索 q",
      formText: "q: 删除文件 支付接口 password",
    };
    assert.equal(workbenchPermission(search, false).decision, "allow");
    assert.equal(workbenchPermission({ ...search, secret: true }, false).decision, "manual");
  }
  assert.equal(
    workbenchPermission({ ...facts, action: "fill", ordinaryFill: true, label: "标题" }, false).decision,
    "allow",
  );
  for (const grant of [false, true]) {
    assert.equal(
      workbenchPermission({ ...facts, action: "fill", ordinaryFill: true, highImpact: true }, grant).decision,
      "confirm",
    );
    assert.equal(workbenchPermission({ ...facts, label: "搜索", submit: true }, grant).decision, "confirm");
    for (const label of ["登录", "Log in", "preferences", "普通配置"]) {
      assert.equal(workbenchPermission({ ...facts, label, submit: true }, grant).decision, "confirm");
      assert.equal(workbenchPermission({ ...facts, label, link: true }, grant).decision, "allow");
    }
    assert.equal(
      workbenchPermission({ ...facts, label: "搜索", search: true, highImpact: true }, grant).decision,
      "confirm",
    );
  }
  assert.equal(workbenchPermission({ ...facts, action: "fill" }, false).decision, "confirm");
});

test("chat sends require both a trusted adapter and an explicit site grant", () => {
  for (const chat of [false, true])
    for (const grant of [false, true])
      assert.equal(
        workbenchPermission({ ...facts, action: "chat_send", chat }, grant).decision,
        chat && grant ? "allow" : "confirm",
      );
  assert.equal(
    workbenchPermission({ ...facts, action: "chat_send", chat: true, secret: true }, true).decision,
    "manual",
  );
});

test("uploads need a trusted file capability, sensitive data stays manual and submission stays confirmed", () => {
  assert.equal(workbenchPermission({ ...facts, action: "upload_file", file: true }, true).decision, "manual");
  assert.equal(
    workbenchPermission({ ...facts, action: "upload_file", file: true, authorizedFile: true }, false)
      .decision,
    "allow",
  );
  assert.equal(
    workbenchPermission(
      { ...facts, action: "upload_file", file: true, authorizedFile: true, secret: true },
      true,
    ).decision,
    "manual",
  );
  assert.equal(
    workbenchPermission({ ...facts, action: "submit_application", label: "Apply" }, true).decision,
    "confirm",
  );
});
