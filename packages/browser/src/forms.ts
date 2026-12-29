import { createHash } from "node:crypto";
import type { FormControl, FormPlan, PageState } from "@pba/contracts/workbench";
import type { ElementHandle } from "playwright";
import { recruitValidationError } from "./recruit-form.ts";

// DOM functions are serialized into the page; they must remain self-contained.
export function controlDescriptor(node: Element): FormControl | null {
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
    const text = labelEl.innerText.replace(/\*/g, "").replace(/\s+/g, " ").trim();
    return text.length <= 120 ? text : "";
  };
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
    const raw = (copy.textContent ?? "").replace(/\s+/g, " ").trim();
    return raw && !/^(请选择|选择|select\b|please select|choose\b)/i.test(raw) ? raw : "";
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
}

export function controlValue(node: Element): { value: string | boolean; committed: boolean; valid: boolean } {
  if (
    node instanceof HTMLLabelElement &&
    node.control instanceof HTMLInputElement &&
    ["radio", "checkbox"].includes(node.control.type)
  )
    node = node.control;
  if (location.origin === "https://careers.tencent.com" && location.pathname === "/resume.html") {
    if (node instanceof HTMLInputElement && node.matches(".country-input,.telephone-region")) {
      const options = Array.from(node.parentElement?.querySelectorAll("ul > li") ?? []);
      const committed =
        !!node.value &&
        options.some((n) => n.textContent?.trim() === node.value) &&
        !options.some((n) => n.checkVisibility());
      return { value: node.value, committed, valid: committed && node.validity.valid };
    }
    if (node.matches("input.el-input__inner") && node.closest(".expect-Work-Cities-select")) {
      const value = Array.from(
        node.closest(".expect-Work-Cities-select")?.querySelectorAll(".el-select__tags-text") ?? [],
      )
        .map((tag) => tag.textContent?.trim() ?? "")
        .join(", ");
      return { value, committed: !!value, valid: !!value };
    }
    if (
      node.matches(
        ".select-wrapper > .select-left,.select-wrapper > .select-right,.education-select > .education-required",
      )
    ) {
      const value = node.textContent?.trim() ?? "";
      const committed = !!value && !["年", "月", "选择学历"].includes(value);
      return { value, committed, valid: committed };
    }
  }
  const valid =
    node.getAttribute("aria-invalid") !== "true" &&
    (!(
      node instanceof HTMLInputElement ||
      node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement
    ) ||
      node.validity.valid);
  if (node instanceof HTMLInputElement && ["checkbox", "radio"].includes(node.type))
    return { value: node.checked, committed: true, valid };
  if (node instanceof HTMLSelectElement)
    return {
      value: Array.from(node.selectedOptions)
        .map((o) => o.label)
        .join(", "),
      committed: !!node.value,
      valid,
    };
  if (node instanceof HTMLInputElement && node.getAttribute("role") === "combobox") {
    // React Select commits the option to a separate selected-value node; the
    // editable input is only a search query. Never treat that query as selection.
    const control = node.closest('[class*="__control"],[class$="-control"]');
    const selected = control?.querySelector('[class*="single-value"],[class*="singleValue"]');
    const option = document.getElementById(node.getAttribute("aria-activedescendant") ?? "");
    let value =
      selected?.textContent?.trim() ||
      (option?.getAttribute("aria-selected") === "true" ? option.textContent?.trim() : "") ||
      "";
    // Greenhouse's phone-country widget renders only a flag and dial code.
    // +1 alone cannot distinguish the US from Canada; read its selected ISO flag.
    if (location.hostname === "job-boards.greenhouse.io" && node.id === "country") {
      const flag = selected?.querySelector(".iti__flag");
      const code = Array.from(flag?.classList ?? [])
        .map((name) => /^iti__([a-z]{2})$/.exec(name)?.[1])
        .find(Boolean);
      if (code) value = new Intl.DisplayNames(["en"], { type: "region" }).of(code.toUpperCase()) ?? value;
    }
    return { value, committed: !!value && !node.value, valid };
  }
  if (
    node.getAttribute("role") === "combobox" &&
    !(
      node instanceof HTMLInputElement ||
      node instanceof HTMLSelectElement ||
      node instanceof HTMLTextAreaElement
    )
  ) {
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
    let value = tags.length ? Array.from(new Set(tags)).join(", ") : "";
    if (!value) {
      const copy = node.cloneNode(true);
      if (copy instanceof Element) {
        for (const ignored of copy.querySelectorAll(
          'input,textarea,select,svg,[aria-hidden="true"],[class*="placeholder" i]',
        ))
          ignored.remove();
        const raw = (copy.textContent ?? "").replace(/\s+/g, " ").trim();
        if (raw && !/^(请选择|选择|select\b|please select|choose\b)/i.test(raw)) value = raw;
      }
    }
    return { value, committed: !!value, valid };
  }
  if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
    return { value: node.value, committed: true, valid };
  return {
    value: node instanceof HTMLElement && node.isContentEditable ? (node.textContent ?? "") : "",
    committed: true,
    valid,
  };
}

export function greenhouseToggle(node: Element): boolean {
  if (
    location.protocol !== "https:" ||
    location.hostname !== "job-boards.greenhouse.io" ||
    !/\/jobs\/\d+/.test(location.pathname)
  )
    return false;
  if (
    !(node instanceof HTMLButtonElement) ||
    node.type !== "button" ||
    node.disabled ||
    node.hasAttribute("formaction")
  )
    return false;
  if (node.getAttribute("aria-label") === "Toggle flyout")
    return !!node
      .closest(".select__control")
      ?.querySelector('input#country[role="combobox"][aria-labelledby="country-label"]');
  if (
    !["resume-text", "cover_letter-text"].includes(node.getAttribute("data-testid") ?? "") ||
    node.textContent?.trim() !== "Enter manually"
  )
    return false;
  // Known ATS attachment widget only; matching button text alone is insufficient.
  const container = node.closest('[class*="file-upload"],[class*="file_upload"],[class*="attachment"]');
  return !!container?.querySelector('input[type="file"][id="resume"],input[type="file"][id="cover_letter"]');
}

export async function readControlState(node: ElementHandle<Element>) {
  const state = await node.evaluate(controlValue);
  const validationError = await node.evaluate(recruitValidationError);
  return { ...state, valid: state.valid && !validationError, validationError };
}

export class WrittenFields {
  private readonly entries = new Map<string, { node: ElementHandle<Element>; value: string | boolean }>();
  clear() {
    for (const entry of this.entries.values()) void entry.node.dispose().catch(() => {});
    this.entries.clear();
  }
  has(key: string): boolean {
    return this.entries.has(key);
  }
  async remember(key: string, node: ElementHandle<Element>, value: string | boolean) {
    const old = this.entries.get(key);
    await old?.node.dispose().catch(() => {});
    const retained = await node.evaluateHandle((el) => el);
    this.entries.set(key, { node: retained, value });
  }
  async verified(key: string, node: ElementHandle<Element>): Promise<string | null> {
    const entry = this.entries.get(key);
    if (!entry) return null;
    const same = await entry.node
      .evaluate((old, current) => old === current && old.isConnected, node)
      .catch(() => false);
    const current = same ? await readControlState(node).catch(() => null) : null;
    if (!current?.committed || !current.valid || current.value !== entry.value) {
      this.entries.delete(key);
      await entry.node.dispose().catch(() => {});
      return null;
    }
    return String(current.value);
  }
}

export function fieldKey(frame: string, descriptor: FormControl): string {
  return createHash("sha256").update(`${frame}/${descriptor.key}/${descriptor.kind}`).digest("hex");
}
export function fieldValueMatches(kind: string, actual: string | boolean, expected: string | boolean) {
  if (actual === expected) return true;
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  if (kind === "tel" && /^[+\d\s().-]+$/.test(actual) && /^[+\d\s().-]+$/.test(expected))
    return actual.replace(/[\s().-]/g, "") === expected.replace(/[\s().-]/g, "");
  return kind === "combobox" && actual.startsWith(`${expected},`);
}
export async function verifyForm(
  plan: FormPlan | undefined,
  page: PageState,
  resolve: (target: PageState["elements"][number]["target"]) => Promise<ElementHandle<Element>>,
) {
  if (!plan || plan.url !== page.url)
    return JSON.stringify({
      kind: "form_verification",
      complete: false,
      reason: "form_plan_missing_or_page_changed",
      count: 0,
    });
  const fields = [];
  for (const expected of plan.fields) {
    const keyMatches = page.elements.filter((e) => e.control && e.control.key === expected.field);
    const labelMatches = keyMatches.length
      ? keyMatches
      : page.elements.filter(
          (e) =>
            e.control &&
            (e.control.label === expected.field || e.name.replace(/\*/g, "").trim() === expected.field),
        );
    const writtenMatches =
      labelMatches.length > 1
        ? labelMatches.filter(
            (e) => e.value !== null && fieldValueMatches(e.control?.kind ?? "", e.value, expected.value),
          )
        : [];
    const matches = writtenMatches.length === 1 ? writtenMatches : labelMatches;
    const field = matches[0];
    let verified = false;
    let validationError: string | null = null;
    if (matches.length === 1 && field) {
      const node = await resolve(field.target);
      try {
        const state = await readControlState(node);
        validationError = state.validationError;
        const value = state.value;
        verified =
          state.committed &&
          state.valid &&
          fieldValueMatches(field.control?.kind ?? "", value, expected.value);
      } finally {
        await node.dispose();
      }
    }
    fields.push({
      field: expected.field,
      verified,
      ...(validationError ? { validationError } : {}),
      reason: verified
        ? null
        : validationError
          ? "site_validation_error"
          : matches.length === 0
            ? "missing"
            : matches.length > 1
              ? "ambiguous"
              : "value_or_selection_unverified",
    });
  }
  return JSON.stringify({
    kind: "form_verification",
    complete: fields.every((f) => f.verified),
    count: fields.length,
    fields,
  });
}
