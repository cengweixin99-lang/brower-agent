import type { Message } from "@earendil-works/pi-ai";
import type { ElementA11y, PageElement, PageState } from "@pba/contracts/workbench";

export interface WorkspaceAttachmentSummary {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  excerpt: string;
}

export interface WorkspaceFileSummary {
  path: string;
  name: string;
  size: number;
  kind: "artifact" | "upload";
}

const MAX_ATTACHMENTS = 12;
const MAX_ATTACHMENT_EXCERPT = 6000;
const MAX_ATTACHMENTS_TOTAL_EXCERPT = 18000;
const MAX_WORKSPACE_FILES_SUMMARY = 30;

export function boundWorkspaceFiles(files: readonly WorkspaceFileSummary[]): WorkspaceFileSummary[] {
  return files.slice(0, MAX_WORKSPACE_FILES_SUMMARY).map((item) => ({
    path: item.path.slice(0, 260),
    name: item.name.slice(0, 200),
    size: item.size,
    kind: item.kind,
  }));
}

export function boundWorkspaceAttachments(
  attachments: readonly WorkspaceAttachmentSummary[],
): WorkspaceAttachmentSummary[] {
  let remaining = MAX_ATTACHMENTS_TOTAL_EXCERPT;
  const bounded: WorkspaceAttachmentSummary[] = [];
  for (const item of attachments.slice(0, MAX_ATTACHMENTS)) {
    const budget = Math.min(MAX_ATTACHMENT_EXCERPT, remaining);
    const excerpt = budget > 0 ? item.excerpt.slice(0, budget) : "";
    remaining = Math.max(0, remaining - excerpt.length);
    bounded.push({
      id: item.id,
      name: item.name.slice(0, 200),
      mimeType: item.mimeType.slice(0, 120),
      size: item.size,
      excerpt,
    });
  }
  return bounded;
}

const PRIMARY_FORM_ACTION_PATTERN =
  /(submit|apply|upload|save|next|continue|confirm|add|edit|update|提交|投递|上传|保存|下一步|继续|确认|添加|新增|更新)/i;

function isFormControlElement(element: PageState["elements"][number]): boolean {
  return Boolean(element.control) || element.role === "textbox" || element.role === "combobox";
}

function isPrimaryFormButton(element: PageState["elements"][number]): boolean {
  return element.role === "button" && PRIMARY_FORM_ACTION_PATTERN.test(element.name);
}

export function isFormLikePage(page: PageState): boolean {
  if (page.formState || page.formPlan || page.task?.kind === "apply_job" || page.task?.kind === "fill_form")
    return true;
  let controls = 0;
  for (const element of page.elements) {
    if (isFormControlElement(element)) {
      controls++;
      if (controls >= 3) return true;
    }
  }
  return false;
}

function boundElementA11y(a11y: ElementA11y | undefined): ElementA11y | undefined {
  if (!a11y) return undefined;
  const bounded: ElementA11y = {};
  if (a11y.checked !== undefined) bounded.checked = a11y.checked;
  if (a11y.expanded !== undefined) bounded.expanded = a11y.expanded;
  if (a11y.selected !== undefined) bounded.selected = a11y.selected;
  if (a11y.disabled !== undefined) bounded.disabled = a11y.disabled;
  if (a11y.pressed !== undefined) bounded.pressed = a11y.pressed;
  if (a11y.invalid !== undefined) bounded.invalid = a11y.invalid;
  if (a11y.level !== undefined) bounded.level = a11y.level;
  if (a11y.sectionPath?.length) {
    const cleaned = a11y.sectionPath
      .map((s) => s.replace(/\s+/g, " ").trim().slice(0, 80))
      .filter((s) => s.length > 0)
      .slice(0, 4);
    if (cleaned.length) bounded.sectionPath = cleaned;
  }
  if (a11y.ariaRef) bounded.ariaRef = a11y.ariaRef.slice(0, 32);
  return Object.keys(bounded).length > 0 ? bounded : undefined;
}

export function compactPageElement(element: PageElement): PageElement {
  const a11y = boundElementA11y(element.a11y);
  const { a11y: _rawA11y, href, ...rest } = element;
  return {
    ...rest,
    name: element.name.slice(0, 200),
    ...(href ? { href: href.slice(0, 400) } : {}),
    ...(a11y ? { a11y } : {}),
  };
}

export function providerPage(page: PageState): PageState {
  // For the supported ChatGPT dialog flow, the current conversation and composer can
  // advance it. Sidebar links/UUID targets are irrelevant, costly and private.
  // Keep the full observation in storage; restrict only the provider projection.
  const plannedChat =
    (page.chat?.adapter === "chatgpt" && page.chat.status === "ready") || page.chat?.adapter === "fixture";
  const elements = plannedChat
    ? page.elements.filter(
        (e) =>
          e.role === "textbox" ||
          (e.role === "button" &&
            /^(发送|发送提示|Send|Send prompt|停止生成|Stop generating|重试|Retry|登录|Log in)$/i.test(
              e.name.trim(),
            )),
      )
    : page.elements;
  const formPage = !plannedChat && isFormLikePage(page);
  return {
    ...page,
    ...(page.task?.attachments
      ? {
          task: {
            ...page.task,
            attachments: page.task.attachments.map((f) => ({ ...f, path: "[authorized file]" })),
          },
        }
      : {}),
    truncated: page.truncated || page.text.length > 6000,
    text: plannedChat
      ? "Current chat content and completion evidence are in chat and progress; unrelated page chrome omitted."
      : page.text.slice(0, 2000) +
        (page.text.length > 6000 ? "\n[omitted]\n" : "") +
        page.text.slice(2000).slice(-4000),
    // Keep all typed fields together: comboboxes are not textboxes. Otherwise
    // unrelated buttons or header links crowd country/city, file inputs and submit
    // buttons out of the first provider page, causing blind inspect_page loops.
    // On non-form pages, preserve natural DOM order across buttons and links so
    // purchase/product links (with hrefs) are not starved behind header buttons.
    elements: (formPage
      ? elements
          .filter((e) => e.role === "option")
          .concat(elements.filter((e) => e.role !== "option" && isFormControlElement(e)))
          .concat(
            elements.filter((e) => e.role !== "option" && !isFormControlElement(e) && isPrimaryFormButton(e)),
          )
          .concat(
            elements.filter(
              (e) =>
                e.role !== "option" &&
                !isFormControlElement(e) &&
                e.role === "button" &&
                !isPrimaryFormButton(e),
            ),
          )
          .concat(
            elements.filter((e) => e.role !== "option" && !isFormControlElement(e) && e.role !== "button"),
          )
      : elements
          .filter((e) => e.role === "option")
          .concat(elements.filter((e) => e.role !== "option" && isFormControlElement(e)))
          .concat(elements.filter((e) => e.role !== "option" && !isFormControlElement(e)))
    )
      .slice(0, 100)
      .map(compactPageElement),
    ...(page.semanticTree ? { semanticTree: page.semanticTree.slice(0, 4000) } : {}),
    ...(page.progress
      ? {
          progress: {
            ...page.progress,
            turns: page.progress.turns.map((t) => ({
              ...t,
              baseline: [],
              candidate: "",
              reply: t.reply.slice(0, 1500),
            })),
          },
        }
      : {}),
    chat: page.chat
      ? {
          ...page.chat,
          messages: page.chat.messages.slice(-12).map((m) => ({ ...m, text: m.text.slice(0, 1500) })),
        }
      : null,
    ...(page.tabs
      ? {
          tabs: page.tabs.slice(0, 5).map((t) => ({
            id: t.id,
            title: t.title.slice(0, 120),
            url: t.url.slice(0, 400),
            active: t.active,
          })),
        }
      : {}),
  };
}

// Compact only the provider view. The durable transcript remains intact for
// original tool-call recovery. Never retain a tool result without its call.
export function recentToolPairs(messages: Message[], maxGroups = 10): Message[] {
  const groups: Message[][] = [];
  for (const message of messages) {
    if (message.role === "toolResult") {
      const last = groups.at(-1);
      if (
        last?.[0]?.role === "assistant" &&
        last[0].content.some((c) => c.type === "toolCall" && c.id === message.toolCallId)
      )
        last.push(message);
    } else groups.push([message]);
  }
  // Pi 1.5 carries instructions AND tool declarations in system messages.
  // They are ordered updates, not disposable conversation turns. Preserve all
  // of them in place, including removals; only age out ordinary message groups.
  const retained = new Set(groups.filter((group) => group[0]?.role !== "system").slice(-maxGroups));
  return groups
    .filter((group) => group[0]?.role === "system" || retained.has(group))
    .flat()
    .map((message) =>
      message.role === "toolResult"
        ? {
            ...message,
            content: message.content.map((c) =>
              c.type === "text"
                ? {
                    ...c,
                    text: c.text.startsWith('{"kind":"article_chunk"') ? c.text : c.text.slice(0, 2000),
                  }
                : c,
            ),
          }
        : message,
    );
}
