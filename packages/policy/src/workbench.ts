// Trusted adapters supply facts and site grants; models cannot choose risk levels.
export interface WorkbenchFacts {
  action:
    | "fill_section"
    | "upload_file"
    | "submit_application"
    | "verify_application"
    | "form_plan"
    | "verify_form"
    | "select_option"
    | "set_checked"
    | "navigate"
    | "read_page"
    | "extract"
    | "fill"
    | "click"
    | "wait"
    | "scroll"
    | "chat_send";
  authorizedFile?: boolean;
  chat?: boolean;
  label: string;
  secret: boolean;
  file: boolean;
  search: boolean;
  link: boolean;
  submit: boolean;
  formText: string;
  // DOM metadata only, excluding values typed by the user or Agent.
  riskContext?: string;
  ordinaryFill?: boolean;
  ordinaryControl?: boolean;
  localToggle?: boolean;
  dismissPromotion?: boolean;
  loginEntry?: boolean;
  highImpact?: boolean;
}
export function workbenchPermission(f: WorkbenchFacts, siteAuthorized: boolean) {
  const decision = (
    level: "L0" | "L1" | "L2" | "L3",
    decision: "allow" | "confirm" | "manual",
    reason: string,
  ) => ({ level, decision, reason });
  if (
    f.secret ||
    /转账|支付|付款|安全凭证|修改密码|重置密码|身份证|信用卡|社会保障|绕过|未授权访问|payment|\bpay\b|transfer money|security credentials|change password|social security|bypass|unauthorized access/i.test(
      `${f.label} ${f.riskContext ?? f.formText}`,
    )
  )
    return decision("L3", "manual", "支付、凭据、高度敏感数据或安全限制不允许 Agent 自主处理");
  if (f.action === "upload_file" && f.authorizedFile)
    return decision("L1", "allow", "仅上传任务明确授权并核对摘要的附件");
  if (f.file && f.action !== "extract")
    return decision("L1", "manual", "普通文件由用户在网页选择；当前工具不读取本机文件");
  if (f.action === "chat_send")
    return f.chat && siteAuthorized
      ? decision("L1", "allow", "显式授权聊天页面内的普通提问")
      : decision("L2", "confirm", "未授权聊天发送");
  if (
    [
      "form_plan",
      "verify_form",
      "verify_application",
      "navigate",
      "read_page",
      "extract",
      "wait",
      "scroll",
    ].includes(f.action)
  )
    return decision("L0", "allow", "浏览和读取公开页面");
  if (
    f.action === "click" &&
    /发布|发送邮件|提交订单|修改账户|删除|publish|send email|submit order|account update|delete/i.test(
      f.label,
    )
  )
    return decision("L2", "confirm", "提交内容、订单、账户变更或删除必须确认具体动作");

  if (f.highImpact && ["fill", "click", "select_option", "set_checked"].includes(f.action))
    return decision("L2", "confirm", "此操作可能修改业务数据、设置或触发下载，需要确认具体目标和内容");
  if (f.action === "click" && f.dismissPromotion && !f.submit && !f.highImpact)
    return decision("L0", "allow", "关闭已识别的必应应用下载推广浮层，不提交内容");
  if (f.action === "click" && f.loginEntry && !f.submit && !f.highImpact)
    return decision("L0", "allow", "打开已识别的官网登录入口；凭据和验证步骤仍由用户处理");
  if (f.search && !f.highImpact && ["fill", "click", "select_option", "set_checked"].includes(f.action))
    return decision("L0", "allow", "已识别的普通搜索填写或提交");
  if ((f.action === "select_option" || f.action === "set_checked") && f.ordinaryControl)
    return decision("L1", "allow", "普通表单字段的明确选择，不提交表单");
  if (f.action === "click" && f.localToggle && !f.submit && !f.highImpact)
    return decision("L1", "allow", "已识别招聘表单的国家选项展开或手动输入切换，不提交申请");
  if (f.action === "fill" && f.ordinaryFill)
    return decision("L1", "allow", "当前任务中的普通非敏感输入，无需整站授权");
  if (f.action === "fill")
    return decision(
      "L1",
      "confirm",
      "尚不能确认此字段是普通输入，请核对字段用途和填写内容；不会授予整站权限",
    );
  if (f.action === "click" && !f.highImpact && f.link && !f.submit)
    return decision("L0", "allow", "搜索或页面导航");
  return decision("L2", "confirm", "提交或影响不明的页面操作，需要确认具体目标和内容");
}
