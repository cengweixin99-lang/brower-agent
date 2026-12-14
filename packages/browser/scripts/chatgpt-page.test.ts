import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatTurn } from "../../contracts/src/workbench/index.ts";
import { verifyTurn } from "../../runtime/src/domain/chat-verification.ts";
import { ChatPage } from "../src/chat-page.ts";
import { chromium, WorkspacePage } from "../src/workbench.ts";

const html = `<main><article><div data-message-id="u" data-message-author-role="user">question</div></article><article><div data-message-id="a" data-message-author-role="assistant"><div class="markdown">answer</div></div><button data-testid="copy-turn-action-button">Copy</button></article></main><textarea id="prompt-textarea">question</textarea><button aria-label="发送提示">发送</button>`;
test("ChatGPT DOM adapter fails closed on ambiguous or incomplete evidence", async (t) => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  const page = await browser.newPage();
  // Every request is fulfilled locally, including the real origin. No DNS,
  // cookies, external service or model calls are involved.
  await page.route("**/*", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: html }));
  const chat = new ChatPage(page, []);
  try {
    await page.goto("https://chatgpt.com/c/local-contract");
    await t.test(
      "loading is distinct from ambiguous DOM, login and challenges; only loading polls",
      async () => {
        const workspace = new WorkspacePage(page);
        await page.setContent("<main></main>");
        assert.equal((await chat.snapshot())?.status, "loading");
        const expired = await workspace.readyChat(async () => {}, performance.now());
        assert.equal(expired?.status, "loading");
        for (const [extra, expected] of [
          ['<button data-testid="login-button">Log in</button>', "login_required"],
          ['<div id="challenge-running">Verify</div>', "challenge"],
        ]) {
          await page.setContent(`<main></main>${extra}`);
          let checks = 0;
          const result = await workspace.readyChat(async () => {
            if (++checks > 2) assert.fail("must not poll an explicit human gate");
          });
          assert.equal(result?.status, expected);
        }
        await page.setContent(`${html}<button data-testid="stop-button">Stop generating</button>`);
        await page.locator("#prompt-textarea").evaluate((node) => node.setAttribute("disabled", ""));
        const streaming = await workspace.readyChat(async () => {});
        assert.equal(streaming?.status, "ready", "reply generation is not initial page loading");
        assert.equal(streaming?.busy, true);
        await page.setContent(html);
      },
    );
    await t.test("Chinese Send, textarea composer, nested markdown and end controls", async () => {
      const s = await chat.inspect("question");
      assert.equal(s.adapter, "chatgpt");
      assert.equal(s.thread, "https://chatgpt.com/c/local-contract");
      assert.equal(s.messages[1]?.text, "answer");
      assert.equal(s.messages[1]?.complete, true);
      await page.locator(".markdown").evaluate((node) => {
        node.setAttribute("data-message-content", "");
      });
      assert.equal((await chat.snapshot())?.messages[1]?.text, "answer");
    });
    await t.test(
      "current markdown composer without an ID is recognized, ambiguous composers are rejected",
      async () => {
        await page.locator("#prompt-textarea").evaluate((el) => {
          const next = document.createElement("div");
          next.contentEditable = "true";
          next.setAttribute("role", "textbox");
          next.setAttribute("data-composer-markdown", "");
          next.setAttribute("aria-label", "询问 ChatGPT");
          next.textContent = "question";
          el.replaceWith(next);
        });
        await page.locator('[aria-label="发送提示"]').evaluate((el) => el.setAttribute("aria-label", "发送"));
        assert.equal((await chat.inspect("question")).status, "ready");
        assert.equal(await chat.sendButton().count(), 1);
        await page.locator("[data-composer-markdown]").evaluate((el) => {
          el.parentElement?.append(el.cloneNode(true));
        });
        assert.equal((await chat.snapshot())?.status, "unavailable");
        await assert.rejects(chat.inspect("question"), /chat_not_ready/);
        await page.setContent(html);
      },
    );
    await t.test(
      "current search-unit message IDs and explicit complete state verify the correct pair",
      async () => {
        await page.setContent(
          `<main><div data-talvt-turn-state="complete"><div data-chatgpt-search-unit-key="turn:0:user" data-chatgpt-search-message-ids="u"><div data-user-message-bubble="true">question</div></div><div data-chatgpt-search-unit-key="turn:1:assistant" data-chatgpt-search-message-ids="a a"><div data-markdown-text-style="assistant-message">answer</div></div><button aria-label="复制">Copy</button></div></main><div contenteditable="true" role="textbox" data-composer-markdown>question</div><button aria-label="发送">Send</button>`,
        );
        const snapshot = await chat.inspect("question");
        assert.deepEqual(
          snapshot.messages.map((m) => [m.id, m.role, m.text, m.complete]),
          [
            ["u", "user", "question", true],
            ["a", "assistant", "answer", true],
          ],
        );
        await page
          .locator("[data-talvt-turn-state]")
          .evaluate((el) => el.setAttribute("data-talvt-turn-state", "streaming"));
        assert.equal((await chat.snapshot())?.messages[1]?.complete, false);
        await page
          .locator('[data-chatgpt-search-unit-key$=":assistant"]')
          .evaluate((el) => el.setAttribute("data-chatgpt-search-message-ids", "a other"));
        assert.equal((await chat.snapshot())?.status, "unavailable");
        await page.setContent(html);
      },
    );
    await t.test(
      "multiline message matching preserves rendered breaks and excludes hidden descendants",
      async () => {
        await page.locator('[data-message-id="u"]').evaluate((el) => {
          el.innerHTML = "first<br>second<span hidden>not sent</span>";
        });
        assert.equal((await chat.snapshot())?.messages[0]?.text, "first\nsecond");
        await page.setContent(html);
      },
    );
    await t.test("hidden duplicate is excluded; visible duplicate identity forces handoff", async () => {
      await page
        .locator("article")
        .first()
        .evaluate((node) => {
          const copy = node.cloneNode(true) as HTMLElement;
          copy.hidden = true;
          node.parentElement?.append(copy);
        });
      assert.equal((await chat.snapshot())?.messages.length, 2);
      await page.locator("article[hidden]").evaluate((node) => node.removeAttribute("hidden"));
      assert.equal((await chat.snapshot())?.status, "unavailable");
      await assert.rejects(chat.inspect("question"), /chat_not_ready/);
      await page.setContent(html);
    });
    await t.test(
      "positive end controls plus stable content are required; stop cancels completion",
      async () => {
        const turn: ChatTurn = {
          id: "t",
          question: "question",
          status: "sending",
          actionId: "act",
          baseline: [],
          userId: null,
          replyId: null,
          reply: "",
          candidate: "",
          candidateAt: 0,
          evidence: [],
        };
        let s = await chat.snapshot();
        assert.ok(s);
        verifyTurn(turn, s, "o1", 1000);
        verifyTurn(turn, s, "o2", 1500);
        assert.equal(turn.status, "sent");
        await page.evaluate(() => {
          const b = document.createElement("button");
          b.setAttribute("aria-label", "停止生成");
          document.body.append(b);
        });
        s = await chat.snapshot();
        assert.ok(s);
        assert.equal(s.busy, true);
        assert.equal(s.messages[1]?.complete, false);
        verifyTurn(turn, s, "o3", 3000);
        assert.equal(turn.status, "sent");
        await page.locator('[aria-label="停止生成"]').evaluate((node) => node.remove());
        await page.locator('[data-testid="copy-turn-action-button"]').evaluate((node) => node.remove());
        s = await chat.snapshot();
        assert.ok(s);
        assert.equal(s.messages[1]?.complete, false);
        await page.setContent(html);
        s = await chat.snapshot();
        assert.ok(s);
        verifyTurn(turn, s, "o4", 4000);
        verifyTurn(turn, s, "o5", 5100);
        assert.equal(turn.status, "verified");
      },
    );
    await t.test("login, challenge and response errors never count as completed replies", async () => {
      for (const [addition, status] of [
        ['<button data-testid="login-button">Log in</button>', "login_required"],
        ['<div id="challenge-running">Verify</div>', "challenge"],
        ['<div role="alert">No response</div><button>Retry</button>', "error"],
      ]) {
        await page.setContent(html);
        if (status === "error")
          await page
            .locator("article")
            .last()
            .evaluate((n, s) => {
              n.insertAdjacentHTML("beforeend", s);
            }, addition ?? "");
        else
          await page.locator("body").evaluate((n, s) => {
            n.insertAdjacentHTML("beforeend", s);
          }, addition ?? "");
        const s = await chat.snapshot();
        assert.equal(s?.status, status);
        assert.equal(s?.messages[1]?.complete, false);
      }
    });
    await t.test("only an actual adapter send links a draft to a new canonical conversation", async () => {
      await page.goto("https://chatgpt.com/");
      const draft = await chat.snapshot();
      assert.ok(draft);
      await page.goto("https://chatgpt.com/c/unrelated");
      assert.equal((await chat.snapshot())?.previousThread, undefined);
      chat.chatgpt.sent(draft.thread, "question");
      assert.equal((await chat.snapshot())?.previousThread, draft.thread);
      await page.goto("https://chatgpt.com/c/another");
      assert.equal((await chat.snapshot())?.previousThread, undefined);
      await page.goto("https://chatgpt.com.evil.invalid/");
      assert.equal(chat.supported(), false);
    });
  } finally {
    await browser.close();
  }
});
