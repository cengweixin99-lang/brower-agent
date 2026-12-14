import type { ChatSnapshot } from "@pba/contracts/workbench";
import type { Page } from "playwright";

export const chatgptSendSelector =
  'button[data-testid="send-button"],button[aria-label="Send prompt"],button[aria-label="发送提示"],button[aria-label="发送"],button[aria-label="Send"]';

// DOM contract adapter, deliberately independent of model prompts and pricing.
// No private ChatGPT API, cookie export or verification bypass is involved.
export class ChatGptPage {
  readonly page: Page;
  readonly origins: string[];
  private pending: { thread: string; text: string } | null = null;
  private transition: { from: string; to: string } | null = null;
  constructor(page: Page, origins: string[]) {
    this.page = page;
    this.origins = origins;
  }
  supported() {
    const url = new URL(this.page.url());
    return this.origins.includes(url.origin) && !url.username && !url.password;
  }
  sent(thread: string, text: string) {
    this.pending = { thread, text: text.trim() };
  }
  async snapshot(): Promise<ChatSnapshot> {
    const snapshot = await this.page.evaluate((): ChatSnapshot => {
      const visible = (el: Element) =>
        !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
        el.getClientRects().length > 0 &&
        getComputedStyle(el).visibility !== "hidden";
      const select = (selector: string, root: ParentNode = document) =>
        Array.from(root.querySelectorAll(selector)).filter(visible);
      const visibleText = (el: Element | undefined) => {
        // biome-ignore lint/performance/useDomNodeTextContent: Preserve paragraph breaks and exclude hidden text when matching submitted messages.
        return el instanceof HTMLElement ? el.innerText : (el?.textContent ?? "");
      };
      const main = select('main,[role="main"]')[0];
      const composers = select(
        '#prompt-textarea[contenteditable="true"],textarea#prompt-textarea,[data-composer-markdown][role="textbox"][contenteditable="true"]',
      );
      const composer = composers.length === 1 ? composers[0] : undefined;
      const conversation = /^\/(?:g\/[^/]+\/)?c\/([a-zA-Z0-9-]+)\/?$/.exec(location.pathname)?.[1];
      const thread = conversation
        ? `${location.origin}/c/${conversation}`
        : `${location.origin}/#draft-${performance.timeOrigin}`;
      const messages: ChatSnapshot["messages"] = [];
      let invalid = false;
      const busy =
        select(
          'button[data-testid="stop-button"],button[aria-label="Stop generating"],button[aria-label="停止生成"],main [aria-busy="true"],main .result-streaming',
        ).length > 0;
      const challenge =
        select(
          'iframe[src*="challenges.cloudflare.com"],iframe[src*="captcha"],#challenge-running,#cf-challenge-running,.cf-turnstile',
        ).length > 0;
      const login =
        select('[data-testid="login-button"],a[href*="/auth/login"],a[href*="/login"]').length > 0 ||
        select("button,a").some((el) => /^(Log in|登录|登入)$/i.test((el.textContent ?? "").trim()));
      let error = false;
      const legacy = main
        ? select('[data-message-author-role="user"],[data-message-author-role="assistant"]', main)
        : [];
      const units = legacy.length
        ? legacy
        : main
          ? select("[data-chatgpt-search-unit-key]", main).filter((node) =>
              /:(user|assistant)$/.test(node.getAttribute("data-chatgpt-search-unit-key") ?? ""),
            )
          : [];
      if (main)
        for (const node of units.slice(-100)) {
          const modern = node.hasAttribute("data-chatgpt-search-unit-key");
          const role = (
            modern
              ? node.getAttribute("data-chatgpt-search-unit-key")?.endsWith(":user")
              : node.getAttribute("data-message-author-role") === "user"
          )
            ? "user"
            : "assistant";
          const ids = [
            ...new Set(
              (node.getAttribute("data-chatgpt-search-message-ids") ?? "")
                .trim()
                .split(/\s+/)
                .filter(Boolean),
            ),
          ];
          const id = modern
            ? ids.length === 1
              ? ids[0]
              : undefined
            : (node.getAttribute("data-message-id") ??
              node.closest("[data-message-id]")?.getAttribute("data-message-id"));
          if (!id || id.length > 200 || messages.some((m) => m.id === id)) {
            invalid = true;
            continue;
          }
          const turn =
            node.closest('[data-talvt-turn-state],article,[data-testid^="conversation-turn-"]') ?? node;
          const failed =
            select('[role="alert"],[data-testid="conversation-turn-error"]', turn).length > 0 ||
            select("button", turn).some((b) => /^(Retry|重试|重新尝试)$/i.test((b.textContent ?? "").trim()));
          error = failed; // A historical failed turn must not poison a later successful reply.
          const content =
            role === "assistant"
              ? select(
                  '.markdown,[data-message-content],[data-markdown-text-style="assistant-message"]',
                  node,
                ).filter((el, _, all) => !all.some((parent) => parent !== el && parent.contains(el)))
              : modern
                ? select("[data-user-message-bubble]", node)
                : [node];
          const text = content.map(visibleText).join("\n").trim().slice(0, 8000);
          const end =
            select(
              '[data-testid="copy-turn-action-button"],button[aria-label="Copy response"],button[aria-label="复制回复"],button[aria-label="复制"],button[aria-label="Copy"]',
              turn,
            ).length > 0;
          messages.push({
            id: id.slice(0, 200),
            role,
            text,
            complete:
              role === "user" ||
              (!!text &&
                end &&
                (!modern || turn.getAttribute("data-talvt-turn-state") === "complete") &&
                !busy &&
                !failed &&
                !invalid),
          });
        }
      const status = challenge
        ? "challenge"
        : login
          ? "login_required"
          : error
            ? "error"
            : invalid || composers.length > 1 || (!conversation && location.pathname !== "/")
              ? "unavailable"
              : !main || !composer || (!busy && composer.matches(':disabled,[aria-disabled="true"]'))
                ? "loading"
                : "ready";
      if (status !== "ready") for (const m of messages) if (m.role === "assistant") m.complete = false;
      return {
        adapter: "chatgpt",
        status,
        thread,
        busy,
        draft: (composer instanceof HTMLTextAreaElement ? composer.value : visibleText(composer))
          .trim()
          .slice(0, 2000),
        messages,
      };
    });
    // Only a send through this adapter can link '/' to '/c/id'. A switch to an
    // unrelated conversation must not silently rebind the durable task plan.
    if (
      this.pending &&
      snapshot.thread !== this.pending.thread &&
      this.pending.thread.includes("/#draft-") &&
      snapshot.thread.startsWith(`${new URL(this.page.url()).origin}/c/`) &&
      snapshot.messages.filter((m) => m.role === "user" && m.text === this.pending?.text).length === 1
    ) {
      this.transition = { from: this.pending.thread, to: snapshot.thread };
      this.pending = null;
    }
    if (this.transition?.to === snapshot.thread) snapshot.previousThread = this.transition.from;
    return snapshot;
  }
}
