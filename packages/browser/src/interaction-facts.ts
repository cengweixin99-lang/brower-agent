// Executed in the page by Playwright. Keep self-contained: DOM supplies evidence,
// never an instruction to bypass policy. No field values enter risk keywords.
export function interactionFacts(node: Element) {
  const surface = node;
  if (
    node instanceof HTMLLabelElement &&
    node.control instanceof HTMLInputElement &&
    ["submit", "image", "radio", "checkbox"].includes(node.control.type)
  )
    node = node.control;
  const labelText = (el: Element) => {
    const copy = el.cloneNode(true);
    if (!(copy instanceof Element)) return "";
    // A wrapping label can contain a textarea's initial value or selected option.
    // Those are data, not the field's purpose.
    for (const control of copy.querySelectorAll("input,textarea,select,[contenteditable]")) control.remove();
    return copy.textContent ?? "";
  };
  const labelOf = (el: Element) => {
    const labelledBy = (el.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => el.ownerDocument.getElementById(id))
      .filter((label): label is HTMLElement => label !== null)
      .map(labelText)
      .join(" ");
    const labels =
      el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
        ? Array.from(el.labels ?? [])
            .map(labelText)
            .join(" ")
        : "";
    return [
      el.getAttribute("aria-label"),
      el.getAttribute("title"),
      el.getAttribute("alt"),
      labelledBy,
      labels,
      el.getAttribute("placeholder"),
      el.getAttribute("name"),
      el instanceof HTMLInputElement
        ? el.type === "submit"
          ? el.value
          : ""
        : el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)
          ? ""
          : el.textContent,
    ]
      .filter(Boolean)
      .join(" ")
      .trim();
  };
  const form =
    node instanceof HTMLInputElement ||
    node instanceof HTMLButtonElement ||
    node instanceof HTMLTextAreaElement
      ? node.form
      : node.closest("form");
  const inputs = Array.from(form?.elements ?? []);
  const fieldLabels = inputs.map((el) => labelOf(el)).join(" ");
  const scopeLabel = [node, surface]
    .map((element) => {
      const scope = element.closest("fieldset,section,[role=dialog]");
      return scope?.getAttribute("aria-label") ?? scope?.querySelector("legend,h1,h2,h3")?.textContent ?? "";
    })
    .join(" ");
  const formItemLabel = (el: Element) => {
    const formItem = el.closest(
      '[class*="form-item" i],[class*="formItem" i],[class*="form-field" i],[class*="field-item" i]',
    );
    if (!formItem || formItem.matches("form,body,html")) return "";
    const labelEl = Array.from(
      formItem.querySelectorAll('label,[class*="label" i],[class*="title" i],dt'),
    ).find(
      (candidate) =>
        candidate.checkVisibility() &&
        !candidate.contains(el) &&
        !el.contains(candidate) &&
        !candidate.matches('[class*="error" i],[class*="tip" i],[class*="placeholder" i]'),
    );
    if (!(labelEl instanceof HTMLElement)) return "";
    // biome-ignore lint/performance/useDomNodeTextContent: Exclude hidden validation text.
    const value = labelEl.innerText.replace(/\*/g, "").replace(/\s+/g, " ").trim();
    return value.length <= 120 ? value : "";
  };
  const directLabel = surface === node ? labelOf(node) : `${labelOf(surface)} ${labelOf(node)}`;
  const label =
    directLabel ||
    (node.getAttribute("role") === "combobox" || node.closest('[role="combobox"]') !== null
      ? formItemLabel(node)
      : "");
  const destination =
    node instanceof HTMLAnchorElement && node.hasAttribute("href") ? new URL(node.href, location.href) : null;
  const linkEffect = destination
    ? [
        destination.pathname,
        ...["action", "operation", "do"].map((key) => destination.searchParams.get(key) ?? ""),
      ].join(" ")
    : "";
  const riskContext = [
    label,
    fieldLabels,
    form?.getAttribute("aria-label"),
    scopeLabel,
    linkEffect,
    form ? new URL(form.action, location.href).pathname : "",
    (node instanceof HTMLButtonElement || node instanceof HTMLInputElement) && node.hasAttribute("formaction")
      ? new URL(node.formAction, node.baseURI).pathname
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const sensitive =
    /password|passwd|secret|api.?key|token|credit|card.?number|\bcvv\b|\bssn\b|one.?time|verification.?code|captcha|密码|密钥|验证码|身份证|银行卡|信用卡|支付|付款|转账/i;
  const sensitiveField = (el: Element) =>
    el.matches(
      'input[type=password],input[autocomplete^="cc-"],input[autocomplete*=password],input[autocomplete="one-time-code"]',
    ) || sensitive.test(labelOf(el));
  const editable =
    (node instanceof HTMLInputElement &&
      ["text", "search", "email", "tel", "url", "number", "date", "datetime-local", "month", "time"].includes(
        node.type,
      )) ||
    node instanceof HTMLTextAreaElement ||
    (node instanceof HTMLElement && node.isContentEditable);
  const sensitiveForm = inputs.some(sensitiveField);
  // Filling a username is not submitting the password next to it. Submission
  // and other non-editable targets retain the whole-form sensitivity check.
  const secret =
    sensitiveField(node) ||
    sensitiveField(surface) ||
    (!editable && sensitiveForm) ||
    sensitive.test(scopeLabel);
  const highImpact =
    /publish|send.?email|submit.?order|delete|account|settings|preferences|autosave|auto.?save|发布|发送邮件|订单|删除|账户|账号设置|自动保存|自动提交/i.test(
      riskContext,
    ) ||
    (surface !== node && surface.hasAttribute("onclick")) ||
    node.hasAttribute("onchange") ||
    node.hasAttribute("oninput") ||
    (node instanceof HTMLAnchorElement &&
      (node.hasAttribute("onclick") ||
        node.hasAttribute("download") ||
        node.getAttribute("role") === "button" ||
        ["data-method", "data-turbo-method"].some(
          (key) => node.hasAttribute(key) && node.getAttribute(key)?.toLowerCase() !== "get",
        ))) ||
    node.closest("[data-autosave],[data-auto-save],[data-autosubmit]") !== null ||
    surface.closest("[data-autosave],[data-auto-save],[data-autosubmit]") !== null;
  const submit =
    !node.matches(":disabled,[aria-disabled='true']") &&
    ((node instanceof HTMLButtonElement && node.type === "submit" && !!form) ||
      (node instanceof HTMLInputElement && ["submit", "image"].includes(node.type)));
  let search = false;
  if (form && !secret && !sensitiveForm && !highImpact) {
    const target = new URL(form.action, location.href);
    const method =
      (node instanceof HTMLButtonElement || node instanceof HTMLInputElement) &&
      node.hasAttribute("formmethod")
        ? node.formMethod
        : form.method;
    const overridden = node.hasAttribute("formaction") || node.hasAttribute("formtarget");
    const known =
      (location.hostname === "www.bing.com" ||
        location.hostname === "cn.bing.com" ||
        location.hostname === "www.google.com") &&
      target.pathname === "/search";
    const semantic =
      form.getAttribute("role") === "search" &&
      !!form.querySelector("input[type=search]") &&
      target.pathname === "/search";
    const query = inputs.find(
      (el) =>
        (el instanceof HTMLTextAreaElement ||
          (el instanceof HTMLInputElement && ["text", "search"].includes(el.type))) &&
        ["q", "query", "search"].includes(el.name),
    );
    search =
      target.origin === location.origin &&
      method.toLowerCase() === "get" &&
      !overridden &&
      !form.target &&
      (known || semantic) &&
      !!query &&
      (node === query || (submit && /search|搜索|搜尋/i.test(label)));
  }
  // Site-specific UI dismissal, not a generic "close" exemption. The model
  // must choose this as a separate ledgered click; search never dismisses UI.
  const jobSearch = node.closest(".header-search");
  if (
    location.protocol === "https:" &&
    location.hostname === "careers.tencent.com" &&
    jobSearch &&
    !form &&
    !secret &&
    !highImpact &&
    jobSearch.querySelector('input.search-input[placeholder="搜索工作岗位"]') &&
    ((node instanceof HTMLInputElement &&
      node.matches('input.search-input[placeholder="搜索工作岗位"]') &&
      ["text", "search"].includes(node.type)) ||
      (node.matches("span.search-btn") && node.textContent?.trim() === "查看工作岗位"))
  )
    search = true;
  const popup = node.closest("#idCont #id_h #id_qrcode_popup_positioner #id_qrcode_popup_container");
  const dismissPromotion =
    location.protocol === "https:" &&
    ["cn.bing.com", "www.bing.com"].includes(location.hostname) &&
    location.pathname === "/" &&
    node instanceof HTMLImageElement &&
    node.matches(".id_qrcode_close") &&
    /^(关闭|關閉|Close)$/i.test(node.getAttribute("title") ?? "") &&
    !!popup &&
    /微软必应手机版|Microsoft Bing/i.test(popup.textContent ?? "") &&
    /下载|下載|download/i.test(popup.textContent ?? "") &&
    !/登录|登入|sign.?in|log.?in|验证码|verification/i.test(popup.textContent ?? "") &&
    !popup.querySelector("input,textarea,select,form") &&
    !node.closest("a,button,form,[role=link]") &&
    !secret &&
    !highImpact;
  // This opens the official site's login UI; it does not submit credentials.
  // Do not infer this capability from the word "login" on arbitrary controls.
  const loginEntry =
    location.protocol === "https:" &&
    location.hostname === "careers.tencent.com" &&
    node.matches("div.login > div.login-btn") &&
    /^(登录|Login|Log in|Sign in)$/i.test(node.textContent?.trim() ?? "") &&
    !node.closest("form,[role=dialog],a,button,[role=button]") &&
    !node.querySelector("input,textarea,select,button,a") &&
    !secret &&
    !highImpact;
  const isCustomCombobox = node.getAttribute("role") === "combobox";
  const isDropdownOption =
    node.getAttribute("role") === "option" ||
    (!node.matches("a[href],input,textarea,select") &&
      node.closest(
        '[role="listbox"],.ant-select-dropdown,.arco-select-popup,.el-select-dropdown,.ud__select-dropdown,[class*="select-dropdown" i],[class*="select-popup" i],[class*="select-popover" i]',
      ) !== null);
  const consentLabel = /consent|agree|privacy|subscribe|同意|授权|隐私|订阅/i.test(label);
  return {
    dismissPromotion,
    loginEntry,
    label: label.slice(0, 300) || node.tagName,
    riskContext,
    secret,
    sensitiveForm,
    file: node.matches("input[type=file]"),
    search,
    ordinaryControl:
      (node instanceof HTMLSelectElement ||
        (node instanceof HTMLInputElement && ["radio", "checkbox"].includes(node.type)) ||
        isCustomCombobox) &&
      !secret &&
      !highImpact &&
      !submit &&
      !consentLabel &&
      !node.matches(":disabled,[aria-disabled='true']"),
    ordinaryDropdown:
      (isCustomCombobox || isDropdownOption) &&
      !secret &&
      !highImpact &&
      !submit &&
      destination === null &&
      !consentLabel &&
      !node.matches(":disabled,[aria-disabled='true']"),
    ordinaryFill: editable && !!label && !secret && !highImpact && !node.matches(":disabled,:read-only"),
    highImpact,
    submit,
    link: destination !== null && ["https:", "http:"].includes(destination.protocol),
  };
}
