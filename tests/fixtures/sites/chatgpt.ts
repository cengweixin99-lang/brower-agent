import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

// Offline DOM contract replica: deliberately has NO fixture-only thread or
// streaming attributes. The POST receiver independently proves actual sends.
export function chatGptSite() {
  const received: { id: string; text: string }[] = [];
  let mode: "normal" | "login" | "error" | "partial" | "delayed" | "loading" = "normal";
  const server = createServer(async (req, res) => {
    if (req.url === "/send" && req.method === "POST") {
      let body = "";
      for await (const part of req) body += String(part);
      const row = { id: randomUUID(), text: (JSON.parse(body) as { text: string }).text };
      received.push(row);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ...row, mode, reply: `回复：${row.text}。本地完整回复结尾。` }));
      return;
    }
    const thread = randomUUID();
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html lang="zh"><title>Offline ChatGPT contract</title>
<style>body{font:16px system-ui}main{height:400px;overflow:auto}article{padding:10px}#prompt-textarea{border:1px solid;min-height:30px;padding:8px}#composer{position:fixed;bottom:20px;width:90%;background:white}</style>
${mode === "login" ? '<button data-testid="login-button">Log in</button>' : ""}
<main><div id="messages"></div></main><div id="composer" ${["delayed", "loading"].includes(mode) ? "hidden" : ""}><div id="prompt-textarea" class="ProseMirror" role="textbox" aria-label="向 ChatGPT 提问" contenteditable="true"><p></p></div><button aria-label="Send prompt">Send</button></div>
<script>
${mode === "delayed" ? "setTimeout(()=>{const old=document.querySelector('#prompt-textarea');old.replaceWith(old.cloneNode(true));document.querySelector('#composer').hidden=false;},2200);" : ""}
const messages=document.querySelector('#messages');let busy=false;
function message(id,role,text){const a=document.createElement('article');a.dataset.testid='conversation-turn-'+id;const body=document.createElement('div');body.dataset.messageAuthorRole=role;body.dataset.messageId=id;const markdown=document.createElement('div');markdown.className='markdown';markdown.textContent=text;body.append(markdown);a.append(body);messages.append(a);return a;}
document.querySelector('[aria-label="Send prompt"]').onclick=async()=>{
 const c=document.querySelector('#prompt-textarea'),text=(c.value??c.textContent).trim();if(busy||!text)return;busy=true;
 const button=document.querySelector('[aria-label="Send prompt"]');button.disabled=true;
 const reply=await(await fetch('/send',{method:'POST',body:JSON.stringify({text})})).json();
 if(location.pathname==='/')history.pushState(null,'','/c/${thread}');
 message(reply.id,'user',text);const next=c.cloneNode(false);c.replaceWith(next);
 const article=message(reply.id+'-a','assistant','');const body=article.querySelector('.markdown');
 const stop=document.createElement('button');stop.dataset.testid='stop-button';stop.textContent='Stop generating';document.body.append(stop);
 let n=0;const timer=setInterval(()=>{n+=8;body.textContent=reply.reply.slice(0,n);if(n>=reply.reply.length){clearInterval(timer);if(reply.mode==='partial')return;stop.remove();
 const end=document.createElement('button');if(reply.mode==='error'){end.textContent='Retry';const err=document.createElement('div');err.setAttribute('role','alert');err.textContent='No response';article.append(err);}else{end.dataset.testid='copy-turn-action-button';end.textContent='Copy response';}article.append(end);busy=false;button.disabled=false;}},50);
};
</script></html>`);
  });
  return {
    server,
    received,
    setMode(value: typeof mode) {
      mode = value;
    },
  };
}
