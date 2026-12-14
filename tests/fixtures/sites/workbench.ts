import { createServer } from "node:http";
import { chatFixture } from "./chat.ts";
export function workbenchSite() {
  const chat = chatFixture();
  const visits: { url: string; authenticated: boolean }[] = [];
  const effects: Record<string, number> = {};
  let revision = 0;
  const tamper = () => {
    revision++;
  };
  let releaseSlow = () => {};
  const slow = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const server = createServer(async (request, response) => {
    const url = request.url ?? "/";
    if (url === "/chat" || url === "/send" || url === "/chat-mode") {
      chat.handle(request, response);
      return;
    }
    const authenticated = (request.headers.cookie ?? "").includes("demo_login=fixture");
    visits.push({ url, authenticated });
    if (url === "/fixture-revision") {
      response.end(String(revision));
      return;
    }
    if (url.startsWith("/effect/") && request.method === "POST") {
      const kind = url.slice("/effect/".length);
      effects[kind] = (effects[kind] ?? 0) + 1;
      response.setHeader("content-type", "text/html");
      if (kind === "unknown") {
        response.setHeader("content-length", "1000");
        response.write("<p>accepted");
        setTimeout(() => response.destroy(), 20);
        return;
      }
      response.end("<p>已完成</p>");
      return;
    }
    if (url === "/permissions") {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        `<!doctype html><title>权限验收</title><h1>权限验收</h1><p>${authenticated ? "已登录" : "尚未登录"}</p><label>草稿<input aria-label="草稿"></label><iframe name="receipt" hidden></iframe>${["发布内容", "发送邮件", "提交订单", "删除数据", "支付", "未知回执"].map((name, i) => `<form method="post" action="/effect/${i === 5 ? "unknown" : i}" target="receipt"><input name="content" value="本地模拟内容"><button>${name}</button></form>`).join("")}<script>let revision=${revision};setInterval(async()=>{const next=Number(await (await fetch("/fixture-revision")).text());if(next!==revision){revision=next;document.querySelectorAll("form input").forEach(n=>n.value="changed "+next);}},100)</script>`,
      );
      return;
    }
    if (url === "/slow") await slow;
    if (url === "/login")
      response.setHeader("set-cookie", "demo_login=fixture; HttpOnly; SameSite=Lax; Path=/; Max-Age=86400");
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(
      `<!doctype html><html><head><title>工作区演示</title></head><body style="font:18px system-ui;padding:40px"><h1>本地工作区演示</h1><p>${authenticated || url === "/login" ? "已登录（模拟身份）" : "尚未登录"}</p><a href="/login">模拟登录</a><label>草稿 <input aria-label="草稿" value="" style="width:400px;padding:12px"></label><p>输入仅保存在这个标签页，不写入共享存储。</p><p id="instance"></p><script>document.querySelector('#instance').textContent='页面实例 '+crypto.randomUUID()</script></body></html>`,
    );
  });
  return { server, visits, effects, releaseSlow, tamper, chat };
}
