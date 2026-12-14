import { randomUUID } from "node:crypto";
import { createServer, type RequestListener } from "node:http";

// Local ChatGPT-shaped fixture, not the ChatGPT service. The receiver records
// actual POSTs independently from DOM evidence and model statements.
export function chatFixture() {
  const received: { id: string; text: string; thread: string }[] = [];
  let mode: "normal" | "no-reply" | "partial" = "normal";
  const handle: RequestListener = async (request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/chat-mode") {
      response.end(mode);
      return;
    }
    if (request.url === "/send" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const input = JSON.parse(body) as { text: string; thread: string };
      const row = { id: randomUUID(), ...input };
      received.push(row);
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          ...row,
          mode,
          reply: `已收到问题：${input.text}。这是本地流式回复，包含可核验的最终结尾。`,
        }),
      );
      return;
    }
    const thread = randomUUID();
    response.end(`<!doctype html><title>本地 ChatGPT 动态验收</title><style>body{font:16px system-ui;margin:0}main{height:480px;overflow:auto}#composer{position:fixed;bottom:10px;background:white;width:95%}#prompt-textarea{min-height:30px;border:1px solid;padding:10px}article{padding:16px}</style>
<main data-chat-thread="${thread}"><p>${"历史背景资料 ".repeat(8000)}</p><article data-message-id="old-user" data-message-author-role="user" data-streaming="false">旧问题</article><article data-message-id="old-assistant" data-message-author-role="assistant" data-streaming="false">旧回复，不属于本次任务。</article></main>
<div id="composer"><div id="prompt-textarea" role="textbox" aria-label="向 ChatGPT 提问" contenteditable="true"></div><button data-testid="send-button" type="button">发送</button></div>
<script>
const main=document.querySelector('main');let busy=false;
document.querySelector('[data-testid=send-button]').onclick=async()=>{
 if(busy)return;const composer=document.querySelector('#prompt-textarea');const text=composer.textContent.trim();if(!text)return;busy=true;
 const button=document.querySelector('[data-testid=send-button]');button.disabled=true;
 const receipt=await(await fetch('/send',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text,thread:main.dataset.chatThread})})).json();
 const user=document.createElement('article');user.dataset.messageId=receipt.id;user.dataset.messageAuthorRole='user';user.dataset.streaming='false';user.textContent=text;main.append(user);
 const next=composer.cloneNode(false);composer.replaceWith(next);
 const reply=document.createElement('article');reply.dataset.messageId=receipt.id+'-reply';reply.dataset.messageAuthorRole='assistant';reply.dataset.streaming='true';reply.setAttribute('aria-busy','true');main.append(reply);
 const waitForRecovery=async()=>{while((await(await fetch('/chat-mode')).text())!=='normal')await new Promise(r=>setTimeout(r,100));};
 if(receipt.mode==='no-reply')await waitForRecovery();
 let position=0;const timer=setInterval(async()=>{position+=8;reply.textContent=receipt.reply.slice(0,position);if(position>=receipt.reply.length){clearInterval(timer);if(receipt.mode==='partial')await waitForRecovery();reply.dataset.streaming='false';reply.removeAttribute('aria-busy');busy=false;button.disabled=false;}},60);
};
</script>`);
  };
  return {
    handle,
    received,
    setMode(value: typeof mode) {
      mode = value;
    },
  };
}

export function chatSite() {
  const fixture = chatFixture();
  return { ...fixture, server: createServer(fixture.handle) };
}
