import assert from "node:assert/strict";
import { test } from "node:test";
import { orderedFields } from "./form-execution.ts";
import { formCompletion, formTask, parseFormFields, savedFormPlan } from "./forms.ts";
import { type Action, parseAction } from "./index.ts";
import { legacyTaskContract, parseTaskContract } from "./task.ts";

test("read-only requests do not acquire a form completion requirement", () => {
  assert.equal(formTask("搜索招聘资料，不要填写表单"), false);
  assert.equal(formTask("调研三个框架的官方文档。不要登录、填写表单或发消息。"), false);
  assert.equal(formTask("禁止注册、登录或填写申请表"), false);
  assert.equal(formTask("Research official docs. Do not log in or fill the application form."), false);
  assert.equal(formTask("Read the application form, do not fill it"), false);
  assert.equal(formTask("不要点提交直接填写表单"), true);
  assert.equal(formTask("填写备注，不提交表单"), true);
  assert.equal(formTask("用虚构资料填写申请表，禁止投递"), true);
  for (const goal of [
    "只读核查简历表单，明确尚未填写或投递。",
    "读取简历页面，不得声称简历已经填写或投递。",
    "查看申请表，不能报告已经填写完成。",
  ]) {
    assert.equal(formTask(goal), false, goal);
    assert.equal(formCompletion([], goal), null, goal);
  }
  for (const goal of [
    "申请表尚未填写，请填写姓名。",
    "表单尚未填写但现在请填写姓名。",
    "填写简历，不得声称尚未完成的内容已经填写。",
  ]) {
    assert.equal(formTask(goal), true, goal);
    assert.match(formCompletion([], goal) ?? "", /form_plan_required/, goal);
  }
});
test("form manifests reject duplicate keys, missing values and unbounded plans", () => {
  assert.throws(
    () =>
      parseFormFields([
        { field: "Country", value: "A" },
        { field: "Country", value: "B" },
      ]),
    /duplicate_form_field/,
  );
  assert.throws(() => parseFormFields([{ field: "Name" }]), /invalid_form_value/);
  assert.throws(
    () => parseFormFields(Array.from({ length: 65 }, (_, i) => ({ field: String(i), value: true }))),
    /invalid_form_plan/,
  );
  assert.deepEqual(
    parseFormFields([
      { field: "Name", value: "" },
      { field: "Travel", value: false },
    ]),
    [
      { field: "Name", value: "" },
      { field: "Travel", value: false },
    ],
  );
});

test("explicit task contract is independent of prose and incomplete model plans cannot weaken it", () => {
  const inspect = parseTaskContract({
    version: 1,
    kind: "inspect_form",
    source: "explicit",
    requiredFields: [],
    forbidSubmission: true,
  });
  assert.equal(formCompletion([], "填写二字只是页面标题", inspect), null);
  const fill = parseTaskContract({
    ...inspect,
    kind: "fill_form",
    requiredFields: [
      { field: "name", value: "Example" },
      { field: "country", value: "Portugal" },
    ],
  });
  assert.match(formCompletion([], "这里只核查子步骤", fill) ?? "", /form_plan_required/);
  const actions = [
    {
      request: { type: "form_plan", fields: [{ field: "name", value: "Example" }] },
      outcome: "succeeded",
      binding: { url: "https://example.com" },
    },
  ] as Action[];
  assert.match(formCompletion(actions, "当前子步骤完成", fill) ?? "", /form_contract_incomplete/);
  assert.throws(
    () => parseTaskContract({ ...inspect, requiredFields: [{ field: "name", value: "Example" }] }),
    /invalid_task_fields/,
  );
});

test("section dependencies and application contracts cannot weaken completion", () => {
  const fields = [
    { field: "city", value: "Lisbon", dependsOn: ["country"] },
    { field: "country", value: "Portugal" },
  ];
  assert.deepEqual(
    orderedFields(fields).map((f) => f.field),
    ["country", "city"],
  );
  assert.throws(
    () => orderedFields([{ field: "city", value: "Lisbon", dependsOn: ["missing"] }]),
    /dependency_missing/,
  );
  assert.throws(
    () =>
      orderedFields([
        { field: "a", value: "a", dependsOn: ["b"] },
        { field: "b", value: "b", dependsOn: ["a"] },
      ]),
    /dependency_cycle/,
  );
  assert.throws(() => parseAction({ type: "fill_section", fields: ["a", "a"] }));
  assert.throws(() =>
    parseAction({ type: "fill_section", fields: Array.from({ length: 9 }, (_, i) => String(i)) }),
  );
  assert.equal(legacyTaskContract("去招聘官网投递简历").kind, "apply_job");
  assert.equal(legacyTaskContract("去一个需要登录的招聘官网，投简历试试").kind, "apply_job");
  assert.equal(legacyTaskContract("只读查看简历投递页面").kind, "general");
  assert.equal(legacyTaskContract("填写简历，禁止投递").kind, "fill_form");
  const pending = parseTaskContract(legacyTaskContract("提交简历"));
  assert.match(formCompletion([], "子步骤完成", pending) ?? "", /application_submission_unverified/);
  assert.throws(() => parseTaskContract({ ...pending, source: "explicit" }), /application_contract_required/);
  const task = parseTaskContract({
    ...pending,
    source: "explicit",
    requiredFields: fields,
    application: {
      jobUrl: "https://example.com/jobs/1",
      jobId: "1",
      submitLabel: "Apply",
      formSelector: "#resume",
      receiptSelector: "#receipt",
      jobAttribute: "data-job",
      referenceAttribute: "data-reference",
    },
  });
  const filled = [
    {
      request: { type: "verify_form" },
      outcome: "succeeded",
      result: JSON.stringify({ kind: "form_verification", complete: true, count: 2 }),
    },
  ] as Action[];
  assert.match(formCompletion(filled, "完成", task) ?? "", /submission_unverified/);
  const submitted = (jobId = "1", url = "https://example.com/receipt", reference = "r1") =>
    [
      ...filled,
      {
        request: { type: "submit_application" },
        binding: { receiptBaseline: '["old-receipt"]' },
        outcome: "succeeded",
        result: JSON.stringify({ kind: "application_verification", complete: true, jobId, url, reference }),
      },
    ] as Action[];
  assert.equal(formCompletion(submitted(), "完成", task), null);
  for (const bad of [
    submitted("other"),
    submitted("1", "https://example.com/receipt", "old-receipt"),
    submitted("1", "https://other.example/receipt"),
    submitted("1", "https://example.com/receipt", ""),
  ])
    assert.match(formCompletion(bad, "完成", task) ?? "", /submission_unverified/);
});

test("multi-page form_plan replaces stale search-page plan and legacy apply_job completes after submit click", () => {
  const multiPage = [
    {
      request: { type: "form_plan", fields: [{ field: "搜索职位", value: "全栈" }] },
      outcome: "succeeded",
      binding: { url: "https://jobs.example/campus/position" },
    },
    {
      request: { type: "form_plan", fields: [{ field: "姓名", value: "曾维鑫" }] },
      outcome: "succeeded",
      binding: { url: "https://jobs.example/campus/resume/123/apply" },
    },
    {
      request: { type: "form_plan", fields: [{ field: "邮箱", value: "a@example.com" }] },
      outcome: "succeeded",
      binding: { url: "https://jobs.example/campus/resume/123/apply" },
    },
  ] as Action[];
  assert.deepEqual(savedFormPlan(multiPage), {
    url: "https://jobs.example/campus/resume/123/apply",
    fields: [
      { field: "姓名", value: "曾维鑫" },
      { field: "邮箱", value: "a@example.com" },
    ],
  });

  const legacyApply = parseTaskContract(legacyTaskContract("帮我去字节投递一下简历"));
  assert.equal(legacyApply.kind, "apply_job");
  assert.equal(legacyApply.application, undefined);
  assert.match(
    formCompletion(multiPage, "帮我去字节投递一下简历", legacyApply) ?? "",
    /submission_unverified/,
  );

  const withSubmitClick = [
    ...multiPage,
    {
      request: { type: "click" },
      outcome: "succeeded",
      binding: { url: "https://jobs.example/campus/resume/123/apply", label: "提交简历" },
      permission: { decision: "confirm", level: "L2" },
    },
  ] as Action[];
  assert.equal(formCompletion(withSubmitClick, "帮我去字节投递一下简历", legacyApply), null);
});
