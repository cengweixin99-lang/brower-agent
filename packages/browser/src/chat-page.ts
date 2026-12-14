import type { ChatSnapshot } from "@pba/contracts/workbench";
import { RuntimeError } from "@pba/contracts/workbench";
import type { Page } from "playwright";
import { ChatGptPage, chatgptSendSelector } from "./chatgpt-page.ts";

// Opt-in adapter contract, not a heuristic that grants Send permission to any
// site with a matching button. Gateway separately configures navigation and Send authorization.
export class ChatPage {
  readonly page: Page;
  readonly urls: string[];
  readonly chatgpt: ChatGptPage;
  constructor(page: Page, urls: string[], chatgptOrigins: string[] = ["https://chatgpt.com"]) {
    this.page = page;
    this.urls = urls;
    this.chatgpt = new ChatGptPage(page, chatgptOrigins);
  }
  supported() {
    const url = new URL(this.page.url());
    return this.chatgpt.supported() || this.urls.includes(`${url.origin}${url.pathname}`);
  }
  async snapshot(): Promise<ChatSnapshot | null> {
    if (!this.supported()) return null;
    if (this.chatgpt.supported()) return this.chatgpt.snapshot();
    return this.page.evaluate(() => {
      const root = document.querySelector("main[data-chat-thread]");
      const composer = document.querySelector("#prompt-textarea");
      if (!root || !(composer instanceof HTMLElement)) return null;
      const visible = (el: Element) =>
        !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
        el.getClientRects().length > 0 &&
        getComputedStyle(el).visibility !== "hidden";
      const nodes = Array.from(root.querySelectorAll("[data-message-id][data-message-author-role]"))
        .filter(visible)
        .slice(-100);
      const messages: ChatSnapshot["messages"] = [];
      for (const el of nodes) {
        const role = el.getAttribute("data-message-author-role");
        const id = el.getAttribute("data-message-id");
        if (!id || (role !== "user" && role !== "assistant")) continue;
        messages.push({
          id: id.slice(0, 200),
          role,
          text: (el.textContent ?? "").trim().slice(0, 8000),
          complete: el.getAttribute("data-streaming") === "false",
        });
      }
      return {
        adapter: "fixture" as const,
        thread: `${location.origin}${location.pathname}#${root.getAttribute("data-chat-thread")}`,
        draft: (composer instanceof HTMLTextAreaElement ? composer.value : (composer.textContent ?? ""))
          .trim()
          .slice(0, 2000),
        busy: Array.from(root.querySelectorAll('[data-testid="stop-button"],[aria-busy="true"]')).some(
          visible,
        ),
        messages,
      };
    });
  }
  async inspect(text: string) {
    const snapshot = await this.snapshot();
    if (
      !snapshot ||
      (snapshot.status && snapshot.status !== "ready") ||
      snapshot.busy ||
      snapshot.draft !== text.trim()
    )
      throw new RuntimeError("chat_not_ready");
    const button = this.sendButton();
    if ((await button.count()) !== 1 || !(await button.isEnabled())) throw new RuntimeError("chat_not_ready");
    return snapshot;
  }
  sendButton() {
    return this.page.locator(this.chatgpt.supported() ? chatgptSendSelector : '[data-testid="send-button"]');
  }
  async send(text: string, dispatch: () => Promise<void>) {
    const snapshot = await this.inspect(text);
    const button = this.sendButton();
    await button.click({ trial: true, timeout: 2000 });
    await dispatch();
    if (this.chatgpt.supported()) this.chatgpt.sent(snapshot.thread, text);
    await button.click({ timeout: 2000 });
    // This acknowledges input only. Runtime must separately observe the user
    // message and a complete corresponding assistant reply.
    return "chat_input_dispatched; awaiting page evidence";
  }
}
