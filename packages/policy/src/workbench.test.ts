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

test("tab management actions (open_tab, switch_tab, close_tab) are L0 allow", () => {
  for (const action of ["open_tab", "switch_tab", "close_tab"] as const) {
    const decision = workbenchPermission({ ...facts, action }, false);
    assert.equal(decision.level, "L0", action);
    assert.equal(decision.decision, "allow", action);
    assert.equal(workbenchPermission({ ...facts, action, secret: true }, true).level, "L3", action);
  }
});

test("non-submitting form-filling steps (fill_section, ordinaryControl click, repeatable entries) allow at L1 without weakening submit/delete/payment L2-L3 guards", () => {
  // 1. Batched fill_section allows at L1 when non-sensitive & non-highImpact, but gates on highImpact and secret
  const sectionAllow = workbenchPermission({ ...facts, action: "fill_section", label: "工作经历" }, false);
  assert.equal(sectionAllow.level, "L1");
  assert.equal(sectionAllow.decision, "allow");
  assert.equal(
    workbenchPermission({ ...facts, action: "fill_section", highImpact: true }, true).decision,
    "confirm",
  );
  assert.equal(
    workbenchPermission({ ...facts, action: "fill_section", secret: true }, true).decision,
    "manual",
  );

  // 2. Clicking ordinary radio/checkbox/combobox controls (ordinaryControl=true, non-submit, non-highImpact) allows at L1
  const controlClick = workbenchPermission(
    { ...facts, action: "click", ordinaryControl: true, label: "本科" },
    false,
  );
  assert.equal(controlClick.level, "L1");
  assert.equal(controlClick.decision, "allow");
  // Consent / highImpact / submit controls stay confirm
  assert.equal(
    workbenchPermission({ ...facts, action: "click", ordinaryControl: false, label: "同意隐私政策" }, true)
      .decision,
    "confirm",
  );
  assert.equal(
    workbenchPermission({ ...facts, action: "click", ordinaryControl: true, highImpact: true }, true)
      .decision,
    "confirm",
  );
  assert.equal(
    workbenchPermission({ ...facts, action: "click", ordinaryControl: true, submit: true }, true).decision,
    "confirm",
  );

  // 3. Safe non-submitting repeatable section & form-step controls allow at L1
  for (const label of [
    "添加工作经历",
    "+ 添加教育经历",
    "新增项目经历",
    "Add experience",
    "Add education",
    "展开",
    "收起",
    "下一步",
    "上一步",
    "继续填写",
    "Next step",
  ]) {
    const allow = workbenchPermission({ ...facts, action: "click", label }, false);
    assert.equal(allow.level, "L1", label);
    assert.equal(allow.decision, "allow", label);
    // Same label with submit=true or highImpact=true stays L2 confirm!
    assert.equal(
      workbenchPermission({ ...facts, action: "click", label, submit: true }, true).decision,
      "confirm",
      `${label} submit`,
    );
    assert.equal(
      workbenchPermission({ ...facts, action: "click", label, highImpact: true }, true).decision,
      "confirm",
      `${label} highImpact`,
    );
  }
  assert.equal(
    workbenchPermission({ ...facts, action: "click", formStep: true, label: "切换到教育背景" }, false)
      .decision,
    "allow",
  );
  assert.equal(
    workbenchPermission({ ...facts, action: "click", formStep: true, label: "提交申请" }, true).decision,
    "confirm",
  );

  // 4. Final submissions, irreversible mutations, and generic ambiguous buttons stay strictly L2 confirm
  for (const label of [
    "提交申请",
    "提交简历",
    "立即投递",
    "确认提交",
    "确认投递",
    "Submit",
    "Submit application",
    "Apply now",
    "删除经历",
    "关闭",
    "下一页",
    "继续",
    "Confirm",
  ]) {
    for (const grant of [false, true]) {
      const gated = workbenchPermission({ ...facts, action: "click", label }, grant);
      assert.equal(gated.level, "L2", label);
      assert.equal(gated.decision, "confirm", label);
    }
  }
  // Even with link=true, irreversible submission labels stay L2 confirm
  assert.equal(
    workbenchPermission({ ...facts, action: "click", link: true, label: "立即投递" }, true).decision,
    "confirm",
  );
  // submit_application stays L2 confirm even with formStep/ordinaryControl/siteAuthorized
  const submitApp = workbenchPermission(
    { ...facts, action: "submit_application", formStep: true, ordinaryControl: true, label: "下一步" },
    true,
  );
  assert.equal(submitApp.level, "L2");
  assert.equal(submitApp.decision, "confirm");

  // 5. Labeled non-sensitive fill, non-consent set_checked/select_option, and reversible UI controls allow at L1
  assert.equal(workbenchPermission({ ...facts, action: "fill", label: "期望薪资" }, false).decision, "allow");
  // Unlabeled or raw-tag-name fill stays L1 confirm
  assert.equal(workbenchPermission({ ...facts, action: "fill", label: "INPUT" }, false).decision, "confirm");
  assert.equal(
    workbenchPermission({ ...facts, action: "set_checked", label: "接受调剂" }, false).decision,
    "allow",
  );
  // Consent checkboxes stay L2 confirm even with set_checked
  assert.equal(
    workbenchPermission({ ...facts, action: "set_checked", label: "同意用户隐私协议" }, true).decision,
    "confirm",
  );
  for (const label of ["编辑", "取消", "跳过", "筛选", "基本信息", "保存草稿", "Cancel", "Preview", "Edit"]) {
    assert.equal(workbenchPermission({ ...facts, action: "click", label }, false).decision, "allow", label);
    assert.equal(
      workbenchPermission({ ...facts, action: "click", label, submit: true }, true).decision,
      "confirm",
      `${label} submit`,
    );
    assert.equal(
      workbenchPermission({ ...facts, action: "click", label, highImpact: true }, true).decision,
      "confirm",
      `${label} highImpact`,
    );
  }
});
