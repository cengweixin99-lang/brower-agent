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
    | "open_tab"
    | "switch_tab"
    | "close_tab"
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
  formStep?: boolean;
  dismissPromotion?: boolean;
  loginEntry?: boolean;
  highImpact?: boolean;
}
const IRREVERSIBLE_CLICK_LABEL =
  /发布|发送邮件|发送消息|提交订单|提交申请|提交简历|确认提交|立即提交|立即投递|确认投递|修改账户|删除|注销|publish|send email|send message|submit order|submit application|apply now|account update|delete|remove account|\bsubmit\b/i;

const CONSENT_LABEL = /consent|agree|privacy|subscribe|terms|policy|authorize|同意|授权|隐私|订阅|协议|条款/i;

const RAW_TAG_LABEL = /^(?:INPUT|TEXTAREA|SELECT|DIV|SPAN|BUTTON|LABEL)$/i;

const SAFE_FORM_STEP_LABEL =
  /^(?:\+?\s*(?:添加|新增|增加|编辑|修改)(?:工作经历|教育经历|项目经历|实习经历|在校经历|校园经历|获奖经历|语言能力|专业技能|资格证书|证书|作品|经历|一条|一项|信息|简历)?|展开|收起|展开全部|折叠|下一步|上一步|继续填写|手动填写|完善简历|跳过解析|保存草稿|暂存|暂存草稿|取消|暂不|跳过|稍后再说|我知道了|知道了|基本信息|教育经历|工作经历|实习经历|项目经历|在校经历|个人优势|附件简历|全部|筛选|筛选条件|重置|清空|收起筛选|更多筛选|查看详情|查看更多|详情|预览|切换|刷新|返回|重新上传|更换简历|\+?\s*add(?:\s+(?:work\s+experience|experience|education|project|internship|skill|language|award|certificate|another|more|item|entry|section))?|edit(?:\s+\w+)?|expand|collapse|show\s+more|show\s+less|next\s+step|previous\s+step|next|back|previous|continue\s+filling|save\s+draft|cancel|skip|not\s+now|got\s+it|filter|reset|preview|details|refresh)$/i;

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
  if (f.action === "submit_application")
    return decision("L2", "confirm", "最终提交申请属于不可逆操作，必须由用户明确确认");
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
      "open_tab",
      "switch_tab",
      "close_tab",
      "read_page",
      "extract",
      "wait",
      "scroll",
    ].includes(f.action)
  )
    return decision("L0", "allow", "浏览和读取公开页面");
  if (f.action === "click" && IRREVERSIBLE_CLICK_LABEL.test(f.label))
    return decision("L2", "confirm", "提交内容、投递申请、订单、账户变更或删除必须确认具体动作");
  if (f.action === "click" && f.submit && !f.search)
    return decision("L2", "confirm", "表单提交按钮必须由用户确认具体目标和内容");

  if (f.highImpact && ["fill", "fill_section", "click", "select_option", "set_checked"].includes(f.action))
    return decision("L2", "confirm", "此操作可能修改业务数据、设置或触发下载，需要确认具体目标和内容");
  if (f.action === "click" && f.dismissPromotion && !f.submit && !f.highImpact)
    return decision("L0", "allow", "关闭已识别的必应应用下载推广浮层，不提交内容");
  if (f.action === "click" && f.loginEntry && !f.submit && !f.highImpact)
    return decision("L0", "allow", "打开已识别的官网登录入口；凭据和验证步骤仍由用户处理");
  if (f.search && !f.highImpact && ["fill", "click", "select_option", "set_checked"].includes(f.action))
    return decision("L0", "allow", "已识别的普通搜索填写或提交");
  if (f.action === "fill_section")
    return decision("L1", "allow", "批量填写当前表单分区的普通字段，不提交表单");
  const trimmedLabel = f.label.trim();
  const hasMeaningfulLabel = trimmedLabel.length > 0 && !RAW_TAG_LABEL.test(trimmedLabel);
  if (
    (f.action === "select_option" || f.action === "set_checked" || f.action === "click") &&
    f.ordinaryControl &&
    !f.submit &&
    !f.highImpact
  )
    return decision("L1", "allow", "普通表单字段的明确选择，不提交表单");
  if (
    (f.action === "select_option" || f.action === "set_checked") &&
    !f.submit &&
    !f.highImpact &&
    hasMeaningfulLabel &&
    !CONSENT_LABEL.test(trimmedLabel)
  )
    return decision("L1", "allow", "普通非同意类表单选项的选择或勾选，不提交表单");
  if (f.action === "click" && f.localToggle && !f.submit && !f.highImpact)
    return decision("L1", "allow", "已识别招聘表单的国家选项展开或手动输入切换，不提交申请");
  if (
    f.action === "click" &&
    !f.submit &&
    !f.highImpact &&
    (f.formStep || SAFE_FORM_STEP_LABEL.test(trimmedLabel))
  )
    return decision("L1", "allow", "非提交性的表单分区编辑或页面内可逆交互，不提交申请");
  if (f.action === "fill" && (f.ordinaryFill || hasMeaningfulLabel))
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
