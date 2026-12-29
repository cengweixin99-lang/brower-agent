import type { ElementA11y, FormControl } from "@pba/contracts/workbench";

export interface BatchNodeItem {
  index: number;
  role: string;
  name: string;
}

export interface BatchNodeResult {
  index: number;
  secret: boolean;
  name?: string;
  control?: FormControl;
  a11y?: ElementA11y;
}

// Serialized by Playwright into the target frame. Must remain completely self-contained
// (no closed-over imports, no eval/new Function) so it works under strict CSP.
export function inspectFrameBatch(
  state: { nodes: Element[] },
  arg: { items: BatchNodeItem[]; includeControls: boolean },
): BatchNodeResult[] {
  const results: BatchNodeResult[] = [];
  const isTencentResume =
    location.origin === "https://careers.tencent.com" && location.pathname === "/resume.html";
  const isGreenhouseJob =
    location.protocol === "https:" &&
    location.hostname === "job-boards.greenhouse.io" &&
    /\/jobs\/\d+/.test(location.pathname);
  const sensitivePattern =
    /password|passwd|secret|api.?key|token|credit|card.?number|\bcvv\b|\bssn\b|one.?time|verification.?code|captcha|密码|密钥|验证码|身份证|银行卡|信用卡|支付|付款|转账/i;

  const cleanText = (raw: string | null | undefined, max = 60): string =>
    (raw ?? "").replace(/\*/g, "").replace(/\s+/g, " ").trim().slice(0, max);

  const labelText = (el: Element): string => {
    const copy = el.cloneNode(true);
    if (!(copy instanceof Element)) return "";
    for (const control of copy.querySelectorAll("input,textarea,select,[contenteditable]")) control.remove();
    return copy.textContent ?? "";
  };

  const labelOf = (el: Element): string => {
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

  const sensitiveField = (el: Element): boolean =>
    el.matches(
      'input[type=password],input[autocomplete^="cc-"],input[autocomplete*=password],input[autocomplete="one-time-code"]',
    ) || sensitivePattern.test(labelOf(el));

  const isSecretNode = (raw: Element): boolean => {
    const surface = raw;
    let node = raw;
    if (
      node instanceof HTMLLabelElement &&
      node.control instanceof HTMLInputElement &&
      ["submit", "image", "radio", "checkbox"].includes(node.control.type)
    )
      node = node.control;
    const form =
      node instanceof HTMLInputElement ||
      node instanceof HTMLButtonElement ||
      node instanceof HTMLTextAreaElement
        ? node.form
        : node.closest("form");
    const inputs = Array.from(form?.elements ?? []);
    const scopeLabel = [node, surface]
      .map((element) => {
        const scope = element.closest("fieldset,section,[role=dialog]");
        return (
          scope?.getAttribute("aria-label") ?? scope?.querySelector("legend,h1,h2,h3")?.textContent ?? ""
        );
      })
      .join(" ");
    const editable =
      (node instanceof HTMLInputElement &&
        [
          "text",
          "search",
          "email",
          "tel",
          "url",
          "number",
          "date",
          "datetime-local",
          "month",
          "time",
        ].includes(node.type)) ||
      node instanceof HTMLTextAreaElement ||
      (node instanceof HTMLElement && node.isContentEditable);
    const sensitiveForm = inputs.some(sensitiveField);
    return (
      sensitiveField(node) ||
      sensitiveField(surface) ||
      (!editable && sensitiveForm) ||
      sensitivePattern.test(scopeLabel)
    );
  };

  const resolveAriaLabel = (el: Element): string => {
    const direct = cleanText(el.getAttribute("aria-label"));
    if (direct) return direct;
    const labelledBy = (el.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => cleanText(document.getElementById(id)?.textContent))
      .filter(Boolean)
      .join(" ");
    return cleanText(labelledBy);
  };

  const computeSectionPath = (raw: Element): string[] | undefined => {
    const segments: string[] = [];
    let current: Element | null = raw.parentElement;
    for (let hops = 0; current && hops < 12 && segments.length < 3; hops++) {
      const tag = current.tagName;
      if (tag === "BODY" || tag === "HTML") break;
      const role = current.getAttribute("role");
      let segment = "";
      if (role === "dialog" || role === "alertdialog" || tag === "DIALOG") {
        const heading =
          resolveAriaLabel(current) ||
          cleanText(current.querySelector("h1,h2,h3,h4,[class*='title' i]")?.textContent);
        segment = heading ? `dialog: ${heading}` : "dialog";
      } else if (tag === "FIELDSET") {
        segment = cleanText(current.querySelector(":scope > legend")?.textContent);
      } else if (role === "listitem" || tag === "LI") {
        const heading = cleanText(
          current.querySelector(":scope > h2,:scope > h3,:scope > h4,:scope > .title,[class*='title' i]")
            ?.textContent,
        );
        segment = heading || "listitem";
      } else if (role === "navigation" || tag === "NAV") {
        const lbl = resolveAriaLabel(current);
        segment = lbl ? `nav: ${lbl}` : "nav";
      } else if (role === "banner" || tag === "HEADER") {
        segment = "header";
      } else if (role === "contentinfo" || tag === "FOOTER") {
        segment = "footer";
      } else if (role === "complementary" || tag === "ASIDE") {
        segment = "aside";
      } else if (role === "region" || tag === "SECTION" || tag === "ARTICLE" || tag === "FORM") {
        const lbl =
          resolveAriaLabel(current) ||
          cleanText(
            current.querySelector(":scope > h1,:scope > h2,:scope > h3,:scope > h4,:scope > .title")
              ?.textContent,
          );
        if (lbl) segment = lbl;
      } else if (role === "main" || tag === "MAIN") {
        segment = "main";
      }
      if (segment && segments[0] !== segment) {
        segments.unshift(segment);
      }
      current = current.parentElement;
    }
    return segments.length ? segments : undefined;
  };

  const computeDomA11y = (raw: Element): ElementA11y | undefined => {
    let target = raw;
    if (
      raw instanceof HTMLLabelElement &&
      raw.control instanceof HTMLInputElement &&
      ["radio", "checkbox"].includes(raw.control.type)
    )
      target = raw.control;
    const a11y: ElementA11y = {};
    let hasAny = false;

    const ariaChecked = target.getAttribute("aria-checked");
    if (target instanceof HTMLInputElement && ["checkbox", "radio"].includes(target.type)) {
      a11y.checked = target.indeterminate ? "mixed" : target.checked;
      hasAny = true;
    } else if (ariaChecked === "true" || ariaChecked === "false" || ariaChecked === "mixed") {
      a11y.checked = ariaChecked === "mixed" ? "mixed" : ariaChecked === "true";
      hasAny = true;
    }

    const ariaExpanded = target.getAttribute("aria-expanded") ?? raw.getAttribute("aria-expanded");
    if (ariaExpanded === "true" || ariaExpanded === "false") {
      a11y.expanded = ariaExpanded === "true";
      hasAny = true;
    } else if (target instanceof HTMLDetailsElement) {
      a11y.expanded = target.open;
      hasAny = true;
    }

    const ariaSelected = target.getAttribute("aria-selected");
    if (ariaSelected === "true" || ariaSelected === "false") {
      a11y.selected = ariaSelected === "true";
      hasAny = true;
    } else if (target instanceof HTMLOptionElement) {
      a11y.selected = target.selected;
      hasAny = true;
    }

    if (target.matches(":disabled,[aria-disabled='true']")) {
      a11y.disabled = true;
      hasAny = true;
    }

    const ariaPressed = target.getAttribute("aria-pressed");
    if (ariaPressed === "true" || ariaPressed === "false" || ariaPressed === "mixed") {
      a11y.pressed = ariaPressed === "mixed" ? "mixed" : ariaPressed === "true";
      hasAny = true;
    }

    if (
      target.getAttribute("aria-invalid") === "true" ||
      ((target instanceof HTMLInputElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLTextAreaElement) &&
        !target.validity.valid)
    ) {
      a11y.invalid = true;
      hasAny = true;
    }

    const ariaLevel = Number(target.getAttribute("aria-level"));
    if (Number.isSafeInteger(ariaLevel) && ariaLevel >= 1 && ariaLevel <= 6) {
      a11y.level = ariaLevel;
      hasAny = true;
    } else {
      const headingMatch = /^H([1-6])$/.exec(target.tagName);
      if (headingMatch?.[1]) {
        a11y.level = Number(headingMatch[1]);
        hasAny = true;
      }
    }

    const sectionPath = computeSectionPath(raw);
    if (sectionPath) {
      a11y.sectionPath = sectionPath;
      hasAny = true;
    }

    return hasAny ? a11y : undefined;
  };

  const inferFormItemLabel = (el: Element): string => {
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

  const readVisibleOptions = (container: Element | null): string[] => {
    if (!container?.checkVisibility()) return [];
    const items = Array.from(container.querySelectorAll('[role="option"],li,[class*="option" i]')).filter(
      (o) =>
        o.checkVisibility() &&
        o.getAttribute("aria-disabled") !== "true" &&
        !o.matches('.disabled,.is-disabled,[class*="disabled" i],[class*="empty" i]') &&
        !o.querySelector('[role="option"],li'),
    );
    return Array.from(
      new Set(
        items
          .map((o) =>
            // biome-ignore lint/performance/useDomNodeTextContent: Only visible option text.
            (o instanceof HTMLElement ? o.innerText : (o.textContent ?? "")).replace(/\s+/g, " ").trim(),
          )
          .filter((t) => t.length > 0 && t.length <= 120),
      ),
    );
  };

  const describeControl = (raw: Element): FormControl | null => {
    let node = raw;
    if (
      node instanceof HTMLLabelElement &&
      node.control instanceof HTMLInputElement &&
      ["radio", "checkbox"].includes(node.control.type)
    )
      node = node.control;
    if (node instanceof HTMLElement && node.isContentEditable)
      return {
        key: node.id || node.getAttribute("aria-label") || "contenteditable",
        kind: "contenteditable",
        required: false,
        options: [],
        actions: ["fill"],
      };
    const isCustomCombobox =
      node.getAttribute("role") === "combobox" &&
      !(
        node instanceof HTMLInputElement ||
        node instanceof HTMLSelectElement ||
        node instanceof HTMLTextAreaElement
      );
    if (
      !isCustomCombobox &&
      !(
        node instanceof HTMLInputElement ||
        node instanceof HTMLSelectElement ||
        node instanceof HTMLTextAreaElement
      )
    )
      return null;
    const combo = node.getAttribute("role") === "combobox";
    const kind =
      node instanceof HTMLSelectElement
        ? "select"
        : combo
          ? "combobox"
          : node instanceof HTMLTextAreaElement
            ? "textarea"
            : node instanceof HTMLInputElement
              ? node.type
              : "combobox";
    const labelledBy = (node.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.replace(/\*/g, "").trim() ?? "")
      .filter(Boolean)
      .join(" ");
    const label =
      (node instanceof HTMLInputElement ||
      node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement
        ? Array.from(node.labels ?? [])
            .map((l) => {
              const copy = l.cloneNode(true);
              if (!(copy instanceof Element)) return "";
              for (const el of copy.querySelectorAll("input,select,textarea")) el.remove();
              return copy.textContent?.trim() ?? "";
            })
            .join(" ")
        : "") ||
      labelledBy ||
      node.getAttribute("aria-label") ||
      (isCustomCombobox || node.closest('[role="combobox"]') ? inferFormItemLabel(node) : "") ||
      "";
    const section = node.closest("fieldset")?.querySelector("legend")?.textContent?.trim() ?? "";
    const path: string[] = [];
    for (let current: Element | null = node; current && path.length < 12; current = current.parentElement) {
      const siblings = Array.from(current.parentElement?.children ?? []).filter(
        (sibling) => sibling.tagName === current?.tagName,
      );
      path.unshift(`${current.tagName.toLowerCase()}:nth-of-type(${siblings.indexOf(current) + 1})`);
      if (current.tagName === "BODY") break;
    }
    const key =
      node.id || [section, node.getAttribute("name"), label].filter(Boolean).join(" / ") || path.join(">");
    const list = document.getElementById(
      node.getAttribute("aria-controls") ?? node.getAttribute("aria-owns") ?? "",
    );
    const popupExpanded =
      isCustomCombobox &&
      (node.getAttribute("aria-expanded") === "true" ||
        node.matches('[class*="open" i],[class*="focused" i],[class*="active" i]') ||
        (document.activeElement !== null && node.contains(document.activeElement)));
    let options: string[];
    if (node instanceof HTMLSelectElement) {
      options = Array.from(node.options)
        .filter((o) => !o.disabled)
        .map((o) => o.label);
    } else {
      options = readVisibleOptions(list);
      if (!options.length && popupExpanded) {
        const popups = Array.from(
          document.querySelectorAll(
            '[role="listbox"],.ant-select-dropdown,.arco-select-popup,.el-select-dropdown,.ud__select-dropdown,[class*="select-dropdown" i],[class*="select-popup" i],[class*="select-popover" i],[class*="dropdown-menu" i]',
          ),
        ).filter((el) => el.checkVisibility());
        for (const popup of popups) {
          options.push(...readVisibleOptions(popup));
        }
        options = Array.from(new Set(options));
      }
    }
    const actions =
      kind === "file"
        ? []
        : kind === "select" || isCustomCombobox
          ? ["select_option"]
          : ["radio", "checkbox"].includes(kind)
            ? ["set_checked"]
            : [
                  "text",
                  "search",
                  "email",
                  "url",
                  "tel",
                  "number",
                  "date",
                  "datetime-local",
                  "month",
                  "time",
                  "textarea",
                  "combobox",
                ].includes(kind)
              ? combo
                ? ["fill", "select_option"]
                : ["fill"]
              : [];
    const group = node instanceof HTMLTextAreaElement ? node.closest('.file-upload[role="group"]') : null;
    const groupLabel = document
      .getElementById(group?.getAttribute("aria-labelledby") ?? "")
      ?.textContent?.replace(/\*/g, "")
      .trim();
    const isDisabled =
      ("disabled" in node && Boolean(node.disabled)) ||
      node.matches(":disabled,[aria-disabled='true']") ||
      ("readOnly" in node && Boolean(node.readOnly));
    const customSelectedText = (() => {
      if (!isCustomCombobox) return "";
      const tags = Array.from(
        node.querySelectorAll(
          '[class*="selection-item" i],[class*="select-view-value" i],[class*="single-value" i],[class*="singleValue" i],[class*="selected-text" i],[class*="tag-content" i],[class*="select-value" i],[class*="selected-value" i]',
        ),
      )
        .filter((el) => el.checkVisibility() && !el.matches('[class*="placeholder" i]'))
        .map((el) =>
          // biome-ignore lint/performance/useDomNodeTextContent: Read visible selected value only.
          (el instanceof HTMLElement ? el.innerText : (el.textContent ?? "")).replace(/\s+/g, " ").trim(),
        )
        .filter((t) => t.length > 0 && !/^(请选择|选择|select\b|please select|choose\b)/i.test(t));
      if (tags.length) return Array.from(new Set(tags)).join(", ");
      const copy = node.cloneNode(true);
      if (!(copy instanceof Element)) return "";
      for (const ignored of copy.querySelectorAll(
        'input,textarea,select,svg,[aria-hidden="true"],[class*="placeholder" i]',
      ))
        ignored.remove();
      const rawText = (copy.textContent ?? "").replace(/\s+/g, " ").trim();
      return rawText && !/^(请选择|选择|select\b|please select|choose\b)/i.test(rawText) ? rawText : "";
    })();
    const resolvedLabel = groupLabel || (isCustomCombobox && label ? label : undefined);
    return {
      ...(resolvedLabel ? { label: resolvedLabel } : {}),
      key: key.slice(0, 300),
      section:
        section ||
        node
          .closest(".information,.experience,.education,section")
          ?.querySelector(".title,h2,h3")
          ?.textContent?.trim()
          .slice(0, 120) ||
        "",
      readOnly: isDisabled,
      valueState:
        node instanceof HTMLInputElement && ["password", "hidden"].includes(node.type)
          ? "redacted"
          : node instanceof HTMLInputElement && node.type === "file"
            ? node.files?.length
              ? "present"
              : "empty"
            : isCustomCombobox
              ? customSelectedText
                ? "present"
                : "empty"
              : node instanceof HTMLInputElement ||
                  node instanceof HTMLSelectElement ||
                  node instanceof HTMLTextAreaElement
                ? node.value
                  ? "present"
                  : "empty"
                : "empty",
      validationError:
        node.getAttribute("aria-invalid") === "true"
          ? "aria-invalid"
          : !(
                node instanceof HTMLInputElement ||
                node instanceof HTMLSelectElement ||
                node instanceof HTMLTextAreaElement
              ) || node.validity.valid
            ? null
            : node.validationMessage.slice(0, 200),
      ...(node instanceof HTMLInputElement && node.type === "file"
        ? {
            file: {
              selectedCount: node.files?.length ?? 0,
              accept: node.accept || null,
              multiple: node.multiple,
            },
          }
        : {}),
      kind,
      required:
        ("required" in node && Boolean(node.required)) ||
        node.getAttribute("aria-required") === "true" ||
        node.classList.contains("required"),
      options: options.slice(0, 80),
      actions: isDisabled ? [] : actions,
    };
  };

  const describeTencentRecruit = (
    node: Element,
  ): { control: FormControl; name?: string } | { control: null; name?: string } => {
    let fieldName: string | undefined;
    if (node.matches("input:not([type=file]):not([type=radio]):not([type=checkbox]),textarea")) {
      if (node.matches(".telephone-input")) {
        fieldName = "手机号码";
      } else {
        const group = node.closest(".resume-module-left,.resume-module-right,.resume-module,.work-describe");
        const heading = group?.querySelector(":scope > p.text");
        if (heading instanceof HTMLElement) {
          const spanText = heading.querySelector("span:first-child")?.textContent?.trim();
          // biome-ignore lint/performance/useDomNodeTextContent: Exclude hidden validation text.
          const extracted = spanText || heading.innerText.trim();
          if (extracted) fieldName = extracted;
        }
      }
    }

    let container = "";
    let label = "";
    const record = node.closest(".create-empirical,.create-education");
    const group = node.closest(".resume-module-left,.resume-module-right,.resume-module,.work-describe");
    const heading = group?.querySelector(":scope > p.text > span:first-child")?.textContent?.trim() ?? "";
    const recIndex = record
      ? Array.from(record.parentElement?.children ?? [])
          .filter((n) => n.className === record.className)
          .indexOf(record) + 1
      : 0;
    const section = record
      ? `${record.matches(".create-empirical") ? "工作经历" : "教育经历"}${recIndex}`
      : "";
    if (node.matches(".select-wrapper > .select-left,.select-wrapper > .select-right") && record) {
      container = ".select-wrapper";
      label = `${section} ${heading}${node.matches(".select-left") ? "年" : "月"}`;
    } else if (node.matches(".education-select > .education-required")) {
      container = ".education-select";
      label = `${section} 学历`;
    } else if (node.matches("input.country-input") && node.parentElement?.matches(".country-select")) {
      container = ".country-select";
      label = heading;
    } else if (node.matches("input.telephone-region") && node.parentElement?.matches(".telephone-select")) {
      container = ".telephone-select";
      label = "手机国家区号";
    } else if (node.matches("input.el-input__inner") && node.closest(".expect-Work-Cities-select")) {
      container = ".expect-Work-Cities-select";
      label = "期望工作城市";
    }
    if (!container || !label) {
      return { control: null, ...(fieldName ? { name: fieldName } : {}) };
    }
    const root = node.closest(container);
    const options = Array.from(root?.querySelectorAll("ul > li") ?? [])
      .filter((option) => !option.matches(".disabled,.is-disabled,[aria-disabled=true]"))
      .map((option) => option.textContent?.trim() ?? "")
      .filter(Boolean);
    const value =
      container === ".expect-Work-Cities-select"
        ? Array.from(root?.querySelectorAll(".el-select__tags-text") ?? [])
            .map((tag) => tag.textContent?.trim() ?? "")
            .join(", ")
        : node instanceof HTMLInputElement
          ? node.value
          : (node.textContent?.trim() ?? "");
    const empty = !value || ["年", "月", "选择学历"].includes(value);
    return {
      name: label,
      control: {
        key: label,
        label,
        section,
        kind: "site_select",
        required: true,
        readOnly: false,
        valueState: empty ? "empty" : "present",
        validationError: null,
        options: options.slice(0, 80),
        actions: ["select_option"],
      },
    };
  };

  const tencentValidationError = (node: Element): string | null => {
    if (node.matches(".telephone-region")) return null;
    const group = node.closest(".resume-module-left,.resume-module-right,.resume-module,.work-describe");
    const error = Array.from(group?.querySelectorAll(".error-msg,.error-text") ?? []).find(
      (n) => n.checkVisibility() && getComputedStyle(n).visibility === "visible" && n.textContent?.trim(),
    );
    return (
      error?.textContent?.trim().slice(0, 200) ||
      (node.classList.contains("error") ? "site_field_invalid" : null)
    );
  };

  const greenhouseToggleName = (node: Element, baseName: string): string | undefined => {
    if (
      !(node instanceof HTMLButtonElement) ||
      node.type !== "button" ||
      node.disabled ||
      node.hasAttribute("formaction")
    )
      return undefined;
    let isToggle = false;
    if (node.getAttribute("aria-label") === "Toggle flyout") {
      isToggle = !!node
        .closest(".select__control")
        ?.querySelector('input#country[role="combobox"][aria-labelledby="country-label"]');
    } else if (
      ["resume-text", "cover_letter-text"].includes(node.getAttribute("data-testid") ?? "") &&
      node.textContent?.trim() === "Enter manually"
    ) {
      const container = node.closest('[class*="file-upload"],[class*="file_upload"],[class*="attachment"]');
      isToggle = !!container?.querySelector(
        'input[type="file"][id="resume"],input[type="file"][id="cover_letter"]',
      );
    }
    if (!isToggle) return undefined;
    const group = node.closest('[role="group"][aria-labelledby]');
    const ctx =
      document.getElementById(group?.getAttribute("aria-labelledby") ?? "")?.textContent?.trim() ?? "";
    return ctx ? `${baseName} — ${ctx}` : undefined;
  };

  for (const item of arg.items) {
    const node = state.nodes[item.index];
    if (!node?.isConnected) continue;

    const a11y = computeDomA11y(node);
    if (!arg.includeControls || item.role === "link") {
      if (a11y) results.push({ index: item.index, secret: false, a11y });
      continue;
    }

    if (isSecretNode(node)) {
      results.push({ index: item.index, secret: true, ...(a11y ? { a11y } : {}) });
      continue;
    }

    let nameOverride: string | undefined;
    let control: FormControl | null = null;
    if (isTencentResume) {
      const recruit = describeTencentRecruit(node);
      if (recruit.name) nameOverride = recruit.name;
      if (recruit.control) control = recruit.control;
    }
    if (!control) control = describeControl(node);
    if (!control && isGreenhouseJob) {
      nameOverride = greenhouseToggleName(node, nameOverride ?? item.name);
    }
    if (control && isTencentResume) {
      control.validationError = tencentValidationError(node) ?? control.validationError ?? null;
    }

    if (nameOverride !== undefined || control !== null || a11y !== undefined) {
      results.push({
        index: item.index,
        secret: false,
        ...(nameOverride !== undefined ? { name: nameOverride } : {}),
        ...(control !== null ? { control } : {}),
        ...(a11y !== undefined ? { a11y } : {}),
      });
    }
  }
  return results;
}
