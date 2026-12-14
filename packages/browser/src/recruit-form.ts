import type { FormControl } from "@pba/contracts/workbench";

export function recruitValidationError(node: Element): string | null {
  if (location.origin !== "https://careers.tencent.com" || location.pathname !== "/resume.html") return null;
  // The dial-code and phone share a heading; its format error belongs to the
  // telephone number, not the already selected country code.
  if (node.matches(".telephone-region")) return null;
  const group = node.closest(".resume-module-left,.resume-module-right,.resume-module,.work-describe");
  const error = Array.from(group?.querySelectorAll(".error-msg,.error-text") ?? []).find(
    (n) => n.checkVisibility() && getComputedStyle(n).visibility === "visible" && n.textContent?.trim(),
  );
  return (
    error?.textContent?.trim().slice(0, 200) ||
    (node.classList.contains("error") ? "site_field_invalid" : null)
  );
}

export function recruitFieldName(node: Element): string | null {
  if (location.origin !== "https://careers.tencent.com" || location.pathname !== "/resume.html") return null;
  if (!node.matches("input:not([type=file]):not([type=radio]):not([type=checkbox]),textarea")) return null;
  if (node.matches(".telephone-input")) return "手机号码";
  const group = node.closest(".resume-module-left,.resume-module-right,.resume-module,.work-describe");
  const heading = group?.querySelector(":scope > p.text");
  if (!(heading instanceof HTMLElement)) return null;
  // biome-ignore lint/performance/useDomNodeTextContent: Exclude hidden validation text.
  return heading.querySelector("span:first-child")?.textContent?.trim() || heading.innerText.trim() || null;
}

// Scoped adapter for the observed Tencent resume widgets. Only DOM state is
// read; Vue internals and application APIs are never used to set form values.
export function recruitControl(node: Element): {
  control: FormControl;
  value: string;
  container: string;
} | null {
  if (location.origin !== "https://careers.tencent.com" || location.pathname !== "/resume.html") return null;
  let container = "";
  let label = "";
  const record = node.closest(".create-empirical,.create-education");
  const group = node.closest(".resume-module-left,.resume-module-right,.resume-module,.work-describe");
  const heading = group?.querySelector(":scope > p.text > span:first-child")?.textContent?.trim() ?? "";
  const index = record
    ? Array.from(record.parentElement?.children ?? [])
        .filter((n) => n.className === record.className)
        .indexOf(record) + 1
    : 0;
  const section = record ? `${record.matches(".create-empirical") ? "工作经历" : "教育经历"}${index}` : "";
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
  if (!container || !label) return null;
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
    container,
    value: empty ? "" : value,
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
}
