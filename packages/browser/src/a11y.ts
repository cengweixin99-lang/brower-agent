import type { ElementA11y, PageElement } from "@pba/contracts/workbench";
import type { Page } from "playwright";

export interface AriaSnapshotJsonNode {
  role: string;
  name?: string;
  checked?: boolean | "mixed";
  disabled?: boolean;
  expanded?: boolean;
  active?: boolean;
  invalid?: boolean | string;
  level?: number;
  pressed?: boolean | "mixed";
  selected?: boolean;
  ref?: string;
  cursor?: string;
  url?: string;
  text?: string;
  children?: Array<AriaSnapshotJsonNode | string>;
}

const MAX_ARIA_NODES = 1200;
const MAX_ARIA_DEPTH = 12;
const MAX_OUTLINE_CHARS = 3000;

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "spinbutton",
  "checkbox",
  "radio",
  "switch",
  "combobox",
  "listbox",
  "option",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "slider",
  "treeitem",
]);

const CONTAINER_LANDMARKS: Record<string, string> = {
  navigation: "nav",
  banner: "header",
  contentinfo: "footer",
  complementary: "aside",
  main: "main",
};

const STRUCTURAL_CONTAINER_ROLES = new Set([
  "dialog",
  "alertdialog",
  "navigation",
  "banner",
  "contentinfo",
  "complementary",
  "main",
  "region",
  "form",
  "group",
  "tabpanel",
  "article",
  "listitem",
  "row",
]);

interface FlattenedAriaEntry {
  role: string;
  normalizedRole: string;
  name: string;
  normalizedName: string;
  strippedName: string;
  url?: string;
  ref?: string;
  a11y: ElementA11y;
  matched: boolean;
}

function normalizeRole(role: string): string {
  const lower = role.trim().toLowerCase();
  if (lower === "searchbox" || lower === "spinbutton" || lower === "input") return "textbox";
  if (lower === "menuitemcheckbox") return "checkbox";
  if (lower === "menuitemradio") return "radio";
  return lower;
}

function normalizeName(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().toLowerCase();
}

function stripNameNoise(raw: string): string {
  return raw.replace(/\*/g, "").replace(/[：:]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function cleanSegment(raw: string, max = 60): string {
  return raw.replace(/\*/g, "").replace(/\s+/g, " ").trim().slice(0, max);
}

function isAriaNode(value: unknown): value is AriaSnapshotJsonNode {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      "role" in value &&
      typeof (value as { role?: unknown }).role === "string",
  );
}

function firstChildHeading(node: AriaSnapshotJsonNode): string {
  for (const child of node.children ?? []) {
    if (isAriaNode(child) && child.role === "heading" && child.name) {
      return cleanSegment(child.name);
    }
  }
  return "";
}

function containerLabel(node: AriaSnapshotJsonNode): string | null {
  const role = node.role.toLowerCase();
  if (!STRUCTURAL_CONTAINER_ROLES.has(role)) return null;
  const cleanedName = node.name ? cleanSegment(node.name) : "";
  if (role === "dialog" || role === "alertdialog") {
    const heading = cleanedName || firstChildHeading(node);
    return heading ? `dialog: ${heading}` : "dialog";
  }
  const landmark = CONTAINER_LANDMARKS[role];
  if (landmark) {
    return cleanedName ? `${landmark}: ${cleanedName}` : landmark;
  }
  if (role === "listitem") {
    return cleanedName || firstChildHeading(node) || "listitem";
  }
  if (cleanedName) return cleanedName;
  const heading = firstChildHeading(node);
  return heading || null;
}

const INPUT_VALUE_ROLES = new Set(["textbox", "searchbox", "spinbutton", "combobox"]);
const SENSITIVE_NAME_PATTERN =
  /password|passwd|secret|api.?key|token|credit|card.?number|\bcvv\b|\bssn\b|one.?time|verification.?code|captcha|密码|密钥|验证码|身份证|银行卡|信用卡|支付|付款|转账/i;

function sanitizeAriaNode(node: AriaSnapshotJsonNode, depth = 0): AriaSnapshotJsonNode {
  const role = node.role.toLowerCase();
  const stripStringChildren =
    INPUT_VALUE_ROLES.has(role) || (typeof node.name === "string" && SENSITIVE_NAME_PATTERN.test(node.name));
  const sanitized: AriaSnapshotJsonNode = { role: node.role };
  if (node.name !== undefined) sanitized.name = node.name;
  if (node.checked !== undefined) sanitized.checked = node.checked;
  if (node.disabled !== undefined) sanitized.disabled = node.disabled;
  if (node.expanded !== undefined) sanitized.expanded = node.expanded;
  if (node.active !== undefined) sanitized.active = node.active;
  if (node.invalid !== undefined) sanitized.invalid = node.invalid;
  if (node.level !== undefined) sanitized.level = node.level;
  if (node.pressed !== undefined) sanitized.pressed = node.pressed;
  if (node.selected !== undefined) sanitized.selected = node.selected;
  if (node.ref !== undefined) sanitized.ref = node.ref;
  if (node.cursor !== undefined) sanitized.cursor = node.cursor;
  if (node.url !== undefined) sanitized.url = node.url;
  // Never copy `node.text` (Playwright ariaSnapshotJSON exposes cleartext password/OTP/CVV input values there).
  if (depth < MAX_ARIA_DEPTH && Array.isArray(node.children)) {
    const children: Array<AriaSnapshotJsonNode | string> = [];
    for (const child of node.children) {
      if (typeof child === "string") {
        if (!stripStringChildren) children.push(child);
      } else if (isAriaNode(child)) {
        children.push(sanitizeAriaNode(child, depth + 1));
      }
    }
    if (children.length > 0) sanitized.children = children;
  }
  return sanitized;
}

export async function captureAriaSnapshot(
  page: Page,
  timeoutMs = 1500,
): Promise<AriaSnapshotJsonNode | null> {
  if (page.isClosed()) return null;
  try {
    const raw: unknown = await page.ariaSnapshotJSON({ mode: "ai", timeout: timeoutMs });
    if (Array.isArray(raw)) {
      const children = raw
        .filter((item): item is AriaSnapshotJsonNode | string => typeof item === "string" || isAriaNode(item))
        .map((item) => (typeof item === "string" ? item : sanitizeAriaNode(item, 1)));
      return children.length > 0 ? { role: "fragment", children } : null;
    }
    return isAriaNode(raw) ? sanitizeAriaNode(raw, 0) : null;
  } catch {
    return null;
  }
}

export function fuseAriaSnapshot(
  root: AriaSnapshotJsonNode | null,
  elements: PageElement[],
): { semanticTree?: string } {
  if (!root) return {};

  const flattened: FlattenedAriaEntry[] = [];
  const outlineLines: string[] = [];
  let outlineChars = 0;
  let visited = 0;

  const pushOutline = (depth: number, line: string) => {
    if (outlineChars >= MAX_OUTLINE_CHARS) return;
    const indent = "  ".repeat(Math.min(depth, 5));
    const formatted = `${indent}${line}`;
    if (outlineChars + formatted.length + 1 > MAX_OUTLINE_CHARS) return;
    outlineLines.push(formatted);
    outlineChars += formatted.length + 1;
  };

  const walk = (node: AriaSnapshotJsonNode, path: string[], depth: number, outlineDepth: number) => {
    if (visited >= MAX_ARIA_NODES || depth > MAX_ARIA_DEPTH) return;
    visited++;

    const role = node.role.toLowerCase();
    const label = containerLabel(node);
    const nextPath = label && path.at(-1) !== label ? [...path, label].slice(-3) : path;
    let nextOutlineDepth = outlineDepth;

    if (role === "heading" && node.name) {
      const levelSuffix = node.level ? ` [level=${node.level}]` : "";
      pushOutline(outlineDepth, `- heading "${cleanSegment(node.name, 100)}"${levelSuffix}`);
    } else if (
      label &&
      (role === "dialog" || role === "alertdialog" || role in CONTAINER_LANDMARKS || role === "region")
    ) {
      pushOutline(outlineDepth, `[${label}]`);
      nextOutlineDepth = outlineDepth + 1;
    }

    if (INTERACTIVE_ROLES.has(role) || node.cursor === "pointer") {
      const name = (node.name ?? "").trim();
      const a11y: ElementA11y = {};
      if (node.checked === true || node.checked === "mixed") a11y.checked = node.checked;
      if (node.disabled === true) a11y.disabled = true;
      if (node.expanded === true) a11y.expanded = true;
      if (node.selected === true) a11y.selected = true;
      if (node.pressed === true || node.pressed === "mixed") a11y.pressed = node.pressed;
      if (node.invalid === true || (typeof node.invalid === "string" && node.invalid !== "false"))
        a11y.invalid = true;
      if (typeof node.level === "number" && Number.isSafeInteger(node.level)) a11y.level = node.level;
      if (nextPath.length > 0) a11y.sectionPath = [...nextPath];
      if (node.ref) a11y.ariaRef = node.ref;

      flattened.push({
        role,
        normalizedRole: normalizeRole(role),
        name,
        normalizedName: normalizeName(name),
        strippedName: stripNameNoise(name),
        ...(node.url ? { url: node.url } : {}),
        ...(node.ref ? { ref: node.ref } : {}),
        a11y,
        matched: false,
      });
    }

    let activeHeading = "";
    for (const child of node.children ?? []) {
      if (!isAriaNode(child)) continue;
      if (child.role.toLowerCase() === "heading" && child.name) {
        activeHeading = cleanSegment(child.name);
      }
      const childPath =
        activeHeading && child.role.toLowerCase() !== "heading" && nextPath.at(-1) !== activeHeading
          ? [...nextPath, activeHeading].slice(-3)
          : nextPath;
      walk(child, childPath, depth + 1, nextOutlineDepth);
    }
  };

  walk(root, [], 0, 0);

  const mergeA11y = (element: PageElement, entry: FlattenedAriaEntry) => {
    const existing = element.a11y ?? {};
    const merged: ElementA11y = { ...existing };

    if (entry.a11y.checked !== undefined) merged.checked = entry.a11y.checked;
    if (entry.a11y.expanded !== undefined) merged.expanded = entry.a11y.expanded;
    if (entry.a11y.selected !== undefined) merged.selected = entry.a11y.selected;
    if (entry.a11y.disabled !== undefined) merged.disabled = entry.a11y.disabled;
    if (entry.a11y.pressed !== undefined) merged.pressed = entry.a11y.pressed;
    if (entry.a11y.invalid !== undefined) merged.invalid = entry.a11y.invalid;
    if (entry.a11y.level !== undefined) merged.level = entry.a11y.level;
    if (entry.a11y.ariaRef !== undefined) merged.ariaRef = entry.a11y.ariaRef;
    if (
      entry.a11y.sectionPath?.length &&
      (!existing.sectionPath || entry.a11y.sectionPath.length >= existing.sectionPath.length)
    ) {
      merged.sectionPath = entry.a11y.sectionPath;
    }

    if (Object.keys(merged).length > 0) element.a11y = merged;
    if (!element.name.trim() && entry.name) element.name = entry.name.slice(0, 200);
  };

  // Pass 1: Strict document-order queue match by (role, normalizedName, optional href).
  const matchedElements = new Set<number>();
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!el) continue;
    const elRole = normalizeRole(el.role);
    const elName = normalizeName(el.name);
    if (!elName) continue;
    const found = flattened.find(
      (entry) =>
        !entry.matched &&
        entry.normalizedRole === elRole &&
        entry.normalizedName === elName &&
        (!el.href || !entry.url || el.href === entry.url || el.href.endsWith(entry.url)),
    );
    if (found) {
      found.matched = true;
      matchedElements.add(i);
      mergeA11y(el, found);
    }
  }

  // Pass 2: Relaxed match (strips required `*` and punctuation, or matches control.label).
  for (let i = 0; i < elements.length; i++) {
    if (matchedElements.has(i)) continue;
    const el = elements[i];
    if (!el) continue;
    const elRole = normalizeRole(el.role);
    const candidates = [
      stripNameNoise(el.name),
      ...(el.control?.label ? [stripNameNoise(el.control.label)] : []),
    ].filter(Boolean);
    if (candidates.length === 0) continue;
    const found = flattened.find(
      (entry) =>
        !entry.matched &&
        (entry.normalizedRole === elRole ||
          (el.control !== undefined && INTERACTIVE_ROLES.has(entry.role))) &&
        entry.strippedName.length > 0 &&
        candidates.includes(entry.strippedName),
    );
    if (found) {
      found.matched = true;
      matchedElements.add(i);
      mergeA11y(el, found);
    }
  }

  return outlineLines.length > 0 ? { semanticTree: outlineLines.join("\n") } : {};
}
