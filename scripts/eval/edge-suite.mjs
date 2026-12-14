import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { loadEnvFile } from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "../../packages/browser/src/workbench.ts";

const root = process.cwd();
loadEnvFile(path.join(root, ".env"));
if (process.env.PBA_ALLOW_MODEL_CALLS !== "true") {
  console.error("Set PBA_ALLOW_MODEL_CALLS=true in .env to run opt-in real-model evals.");
  process.exit(1);
}

const require = createRequire(path.join(root, "package.json"));
const outDir = path.join(root, ".data", "evals", `edge-suite-${Date.now()}`);
await mkdir(outDir, { recursive: true });

const schema = `wb_eval_${randomUUID().replaceAll("-", "")}`;
const children = [];
let browser;
let failure = null;

const realUpstream = (process.env.PBA_MODEL_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
let proxyDropSocketOnce = false;
let proxyTotalRequests = 0;
let proxyHardDisconnectCount = 0;
let proxyUpstreamErrors = 0;

const modelProxy = createServer(async (req, res) => {
  proxyTotalRequests++;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);

  if (proxyDropSocketOnce && req.method === "POST") {
    proxyDropSocketOnce = false;
    proxyHardDisconnectCount++;
    req.socket.destroy();
    return;
  }

  try {
    const targetUrl = `${realUpstream}${req.url ?? ""}`;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (["host", "content-length", "connection"].includes(k.toLowerCase())) continue;
      if (typeof v === "string") headers[k] = v;
    }
    const upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
      signal: AbortSignal.timeout(120000),
    });
    if (!upstream.ok) proxyUpstreamErrors++;
    const outHeaders = {};
    upstream.headers.forEach((v, k) => {
      if (!["content-encoding", "transfer-encoding", "connection"].includes(k.toLowerCase())) {
        outHeaders[k] = v;
      }
    });
    res.writeHead(upstream.status, outHeaders);
    if (!upstream.body) {
      res.end();
      return;
    }
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
    res.end();
  } catch (err) {
    proxyUpstreamErrors++;
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: String(err) } }));
  }
});

const siteStats = { visits: [], longDraft: "", timeoutAttempts: 0 };

function buildLongCatalogHtml() {
  const cards = [];
  for (let i = 1; i <= 20; i++) {
    const code = `P-${String(i).padStart(2, "0")}`;
    if (i === 17) {
      cards.push(`
        <section class="card target" id="card-17">
          <h2>${code} · 星云高密模块</h2>
          <p><strong>单价：188 元</strong>，满 5 件整单立减 40 元，当前库存 12 件。</p>
          <p>专属核验校验码：<code>SCROLL-KEY-774</code></p>
          <p>适用场景：高并发边缘计算节点与长页面滚动定位验收测试项，位于长文档中下部区域。</p>
        </section>`);
    } else {
      const price = 310 + i * 9;
      cards.push(`
        <section class="card" id="card-${i}">
          <h2>${code} · 常规工业组件 #${i}</h2>
          <p>单价：${price} 元，无满减优惠，库存 ${4 + (i % 7)} 件。</p>
          <p>规格说明：标准机架封装型号 ${code}，用于占位展示长列表中的非目标商品条目，确保目标项位于首屏折叠以下的多屏滚动区域内。批次号 BATCH-2026-${String(i).padStart(3, "0")}，交付周期 7 个工作日。</p>
        </section>`);
    }
  }
  return `<!doctype html><meta charset="utf-8"><title>超长商品目录（滚动测试）</title>
    <style>
      body{font:15px/1.65 system-ui;margin:0;padding:24px;background:#f8fafc;color:#0f172a}
      main{max-width:720px;margin:0 auto}
      .card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;margin-bottom:24px;min-height:280px;box-sizing:border-box}
      .card.target{border-color:#2563eb;background:#eff6ff}
      .draft-box{background:#fff;border:2px solid #0f172a;border-radius:12px;padding:24px;margin-top:32px}
      input{width:100%;padding:10px 12px;font-size:16px;margin-top:8px;border:1px solid #94a3b8;border-radius:8px;box-sizing:border-box}
    </style>
    <main>
      <h1>2026 工业组件完整目录（共 20 项）</h1>
      <p>请向下滚动浏览全部条目，在底部草稿框填写目标项计算结果。</p>
      ${cards.join("\n")}
      <section class="draft-box">
        <h2>底部核查草稿</h2>
        <label>长页核查草稿<input id="long-draft" aria-label="长页核查草稿" placeholder="格式：型号|总价|校验码"></label>
        <p style="color:#64748b;font-size:13px">仅保存草稿，没有提交按钮。</p>
      </section>
    </main>
    <script>
      document.querySelector('#long-draft').addEventListener('input', (e) => {
        fetch('/api/long-draft', { method: 'POST', body: e.target.value });
      });
    </script>`;
}

const site = createServer(async (req, res) => {
  const url = req.url ?? "/";
  if (url === "/api/long-draft" && req.method === "POST") {
    let b = "";
    for await (const c of req) b += String(c);
    siteStats.longDraft = b;
    res.end("ok");
    return;
  }
  siteStats.visits.push({ url, at: Date.now() });

  if (url === "/timeout-report") {
    siteStats.timeoutAttempts++;
    if (siteStats.timeoutAttempts === 1) {
      await delay(12000);
      if (!res.writableEnded) {
        res.writeHead(504, { "content-type": "text/plain; charset=utf-8" });
        res.end("Gateway Timeout");
      }
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<!doctype html><meta charset="utf-8"><title>网络断连与超时恢复验收单</title>
      <article><h1>网络断连与超时恢复验收单</h1><p>验收编号：<strong>NET-RECOVER-609</strong></p><p>核心结论：<strong>断点续传校验通过</strong>。</p></article>`);
    return;
  }

  res.setHeader("content-type", "text/html; charset=utf-8");
  if (url === "/short-notice") {
    res.end(
      `<!doctype html><meta charset="utf-8"><title>季度可靠性简报</title><main><h1>季度可靠性核查简报</h1><p>编号：<strong>CODE-SHORT-540</strong>，可用性 99.97%，平均恢复 1.2 秒，告警归零。</p></main>`,
    );
    return;
  }
  if (url === "/hold-page") {
    res.end(
      `<!doctype html><meta charset="utf-8"><title>接管占位页</title><main><h1>接管占位页</h1><p><a href="/hold-2">第二页</a> | <a href="/hold-3">第三页</a></p></main>`,
    );
    return;
  }
  if (url === "/hold-2" || url === "/hold-3") {
    await delay(1200);
    res.end(
      `<!doctype html><meta charset="utf-8"><title>占位子页</title><main><h1>${url}</h1><p>OK</p></main>`,
    );
    return;
  }
  if (url === "/long-catalog") {
    res.end(buildLongCatalogHtml());
    return;
  }
  if (url === "/multi-entry") {
    res.end(`<!doctype html><meta charset="utf-8"><title>多标签弹窗入口</title>
      <main><h1>多窗口 / 新标签配置查询入口</h1>
        <p><a href="/detail-blank" target="_blank" rel="noopener">查看主配置详情（新标签打开）</a></p>
        <p><button type="button" onclick="window.open('/detail-popup', '_blank')">查看附加服务费（弹窗打开）</button></p>
      </main>`);
    return;
  }
  if (url === "/detail-blank") {
    res.end(
      `<!doctype html><meta charset="utf-8"><title>主配置详情</title><main><h1>主配置详情</h1><p>配置编号：SPEC-BLANK-302，基础价 260 元。</p><p><a href="/multi-entry">返回</a></p></main>`,
    );
    return;
  }
  if (url === "/detail-popup") {
    res.end(
      `<!doctype html><meta charset="utf-8"><title>附加服务费说明</title><main><h1>附加服务费说明</h1><p>费用编号：POPUP-FEE-88，附加服务费 35 元。</p><p><a href="/multi-entry">返回</a></p></main>`,
    );
    return;
  }
  res.end(`<!doctype html><meta charset="utf-8"><title>Home</title><p>Ready</p>`);
});

async function listen(s) {
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return s.address().port;
}
async function freePort() {
  const s = createServer();
  const p = await listen(s);
  await new Promise((r) => s.close(r));
  return p;
}

const origin = `http://127.0.0.1:${await listen(site)}`;
const proxyPort = await listen(modelProxy);
const proxyBaseUrl = `http://127.0.0.1:${proxyPort}`;
const [apiPort, gatewayPort, webPort, cdpPort] = await Promise.all(
  Array.from({ length: 4 }, () => freePort()),
);
const apiOrigin = `http://127.0.0.1:${apiPort}`;
const uiOrigin = `http://127.0.0.1:${webPort}`;

const env = {
  ...process.env,
  PBA_WORKBENCH_SCHEMA: schema,
  PBA_WORKBENCH_QUEUE: schema,
  PBA_WORKSPACE_ID: randomUUID(),
  PBA_WORKBENCH_TOKEN: randomUUID(),
  PBA_MOCK_ORIGIN: origin,
  PBA_PROJECT_ROOT: outDir,
  PBA_TRACE_DIR: path.join(outDir, "diagnostics"),
  PBA_WORKBENCH_API_PORT: String(apiPort),
  PBA_WORKBENCH_GATEWAY_PORT: String(gatewayPort),
  PBA_WORKBENCH_WEB_PORT: String(webPort),
  PBA_DESKTOP_UI_URL: `${uiOrigin}/workbench`,
  PBA_DESKTOP_CDP_PORT: String(cdpPort),
  PBA_DESKTOP_HOME_URL: origin,
  PBA_DESKTOP_BRIDGE_FILE: path.join(outDir, ".data", "desktop-bridge.json"),
  PBA_WORKBENCH_PROFILES: path.join(outDir, "profiles"),
  PBA_BROWSER_MODE: "desktop",
  PBA_EXECUTION_MODE: "pi",
  PBA_MODEL_BASE_URL: proxyBaseUrl,
  PBA_RUN_MAX_REQUESTS: "24",
  PBA_RUN_TOKEN_BUDGET: "240000",
  PBA_WORKBENCH_CHATGPT_ENABLED: "false",
};
delete env.ELECTRON_RUN_AS_NODE;
delete env.PBA_BROWSER_ORIGINS;
delete env.PBA_BROWSER_RESOURCE_ORIGINS;

function launch(name, binary, args, cwd = root) {
  const child = spawn(binary, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const log = createWriteStream(path.join(outDir, `${name}.log`), { mode: 0o600 });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  children.push({ name, child });
  return child;
}

async function api(route, body) {
  const r = await fetch(apiOrigin + route, {
    signal: AbortSignal.timeout(10000),
    ...(body
      ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
      : {}),
  });
  const value = await r.json();
  if (!r.ok) throw Error(`API ${r.status}: ${value.error}`);
  return value;
}

async function waitFor(fn, limit = 45000) {
  const start = Date.now();
  for (;;) {
    try {
      if (await fn()) return;
    } catch {}
    if (Date.now() - start > limit) throw Error("startup or state deadline");
    await delay(250);
  }
}

async function newConversation(ui) {
  const profile = await api("/profiles", {
    commandId: randomUUID(),
    expectedVersion: 0,
    name: `Eval 身份 ${Date.now().toString().slice(-4)}`,
  });
  const conv = await api("/conversations", {
    commandId: randomUUID(),
    expectedVersion: 0,
    profileId: profile.id,
    title: "对话 1",
  });
  await ui.goto(`${uiOrigin}/workbench#${conv.id}`, { waitUntil: "domcontentloaded" });
  await ui.reload({ waitUntil: "domcontentloaded" });
  await ui.waitForFunction(
    (id) => document.querySelector(".workbench-chat")?.getAttribute("data-conversation-id") === id,
    conv.id,
    { timeout: 15000 },
  );
  return conv.id;
}

async function sendPrompt(convId, text) {
  const v = await api(`/conversations/${convId}`);
  return (
    await api(`/conversations/${convId}/messages`, {
      commandId: randomUUID(),
      expectedVersion: v.conversation.version,
      text,
    })
  ).id;
}

async function waitRunTerminal(convId, runId, timeoutMs = 180000) {
  const start = Date.now();
  let sawModelRecovery = false;
  for (;;) {
    const v = await api(`/conversations/${convId}`);
    const r = v.runs.find((x) => x.id === runId);
    if (r?.modelRecovery?.total && r.modelRecovery.total > 0) sawModelRecovery = true;
    if (r && ["completed", "failed", "suspended", "stopped"].includes(r.status)) {
      return { view: v, run: r, sawModelRecovery };
    }
    if (Date.now() - start > timeoutMs) throw Error(`Run ${runId} timeout`);
    await delay(300);
  }
}

async function stopIfSuspended(convId, runId) {
  const v = await api(`/conversations/${convId}`);
  const r = v.runs.find((x) => x.id === runId);
  if (r && r.status === "suspended") {
    await api(`/runs/${runId}/commands`, {
      commandId: randomUUID(),
      expectedVersion: v.conversation.version,
      type: "stop",
    });
    await waitFor(async () => {
      const nv = await api(`/conversations/${convId}`);
      return nv.runs.find((x) => x.id === runId)?.status === "stopped";
    }, 15000);
  }
}

const report = { model: env.PBA_MODEL_ID, tracks: {} };
const onlyTrack2 = process.argv.includes("--only=track2");

try {
  const build = spawn(
    process.execPath,
    ["node_modules/typescript/lib/tsc.js", "-p", "apps/desktop/tsconfig.json"],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  assert.equal(await new Promise((r) => build.once("exit", r)), 0);

  launch(
    "web",
    process.execPath,
    [
      path.join(root, "apps/web/node_modules/vite/bin/vite.js"),
      "--host",
      "127.0.0.1",
      "--port",
      String(webPort),
      "--strictPort",
    ],
    path.join(root, "apps/web"),
  );
  await waitFor(() => fetch(`${uiOrigin}/workbench`).then((r) => r.ok));
  launch("electron", require("electron"), [path.join(root, ".data/desktop/main.js")]);
  await waitFor(() => readFile(env.PBA_DESKTOP_BRIDGE_FILE).then(() => true));
  for (const [name, p] of [
    ["gateway", "browser-worker"],
    ["api", "api"],
    ["worker", "worker"],
  ]) {
    launch(name, process.execPath, [`apps/${p}/src/workbench/main.ts`]);
  }
  await waitFor(() => api("/healthz").then((h) => h.mode === "pi"));

  const bridge = JSON.parse(await readFile(env.PBA_DESKTOP_BRIDGE_FILE, "utf8"));
  browser = await chromium.connectOverCDP(bridge.cdpUrl);
  const ui = browser
    .contexts()
    .flatMap((c) => c.pages())
    .find((p) => p.url().startsWith(uiOrigin));
  assert.ok(ui);
  console.log(JSON.stringify({ outDir, origin, model: env.PBA_MODEL_ID }));

  if (!onlyTrack2) {
    const conv = await newConversation(ui);
    const start = Date.now();
    const runId = await sendPrompt(conv, `打开 ${origin}/short-notice 并完整阅读简报，汇报编号与指标。`);
    const { view: v, run: r } = await waitRunTerminal(conv, runId, 120000);
    report.tracks.shortReportAndTitle = {
      passed:
        r.status === "completed" &&
        !/https?:\/\//i.test(v.conversation.title) &&
        /CODE-SHORT-540/.test(r.summary),
      seconds: Math.round((Date.now() - start) / 1000),
      title: v.conversation.title,
    };
    console.log("TRACK 1A:", JSON.stringify(report.tracks.shortReportAndTitle));
    await stopIfSuspended(conv, runId);
  }

  {
    const conv = await newConversation(ui);
    const start = Date.now();
    const runId = await sendPrompt(
      conv,
      `打开 ${origin}/long-catalog，向下滚动浏览完整商品列表，找到型号 P-17「星云高密模块」，计算买 5 件扣除满减后的总价，并将结果按 型号|总价|校验码 格式写入页面最底部的「长页核查草稿」输入框（仅保留草稿，不提交），最后汇报计算过程。`,
    );
    const { view: v, run: r } = await waitRunTerminal(conv, runId, 180000);
    const cost = v.costs.find((c) => c.runId === runId);
    const actions = v.actions.filter((a) => a.runId === runId);
    report.tracks.longScroll = {
      passed:
        r.status === "completed" &&
        siteStats.longDraft === "P-17|900|SCROLL-KEY-774" &&
        actions.some((a) => a.request.type === "scroll"),
      seconds: Math.round((Date.now() - start) / 1000),
      requests: cost?.requests ?? 0,
      tokens: cost?.settledMicros ?? 0,
      scrollCount: actions.filter((a) => a.request.type === "scroll").length,
      domDraft: siteStats.longDraft,
    };
    console.log("TRACK 2:", JSON.stringify(report.tracks.longScroll));
    await stopIfSuspended(conv, runId);
  }

  if (!onlyTrack2) {
    const conv = await newConversation(ui);
    const start = Date.now();
    proxyDropSocketOnce = true;
    const runId = await sendPrompt(
      conv,
      `打开 ${origin}/timeout-report 并完整阅读网络断连与超时恢复验收单（如果首次加载超时，请重试打开或读取），最后汇报验收编号和核心结论。`,
    );
    const { view: v, run: r, sawModelRecovery } = await waitRunTerminal(conv, runId, 180000);
    const cost = v.costs.find((c) => c.runId === runId);
    report.tracks.disconnectAndTimeout = {
      passed:
        r.status === "completed" &&
        proxyHardDisconnectCount === 1 &&
        (sawModelRecovery || Boolean(r.modelRecovery?.total)) &&
        siteStats.timeoutAttempts >= 2 &&
        /NET-RECOVER-609/.test(r.summary),
      seconds: Math.round((Date.now() - start) / 1000),
      requests: cost?.requests ?? 0,
      tokens: cost?.settledMicros ?? 0,
      timeoutAttempts: siteStats.timeoutAttempts,
    };
    console.log("TRACK 4:", JSON.stringify(report.tracks.disconnectAndTimeout));
    await stopIfSuspended(conv, runId);
  }

  report.proxyStats = { proxyTotalRequests, proxyHardDisconnectCount, proxyUpstreamErrors };
  console.log("EVAL_SUMMARY", JSON.stringify(report, null, 2));
} catch (err) {
  failure = err instanceof Error ? err.message : String(err);
  console.error("EVAL_ERROR:", failure);
  process.exitCode = 1;
} finally {
  await writeFile(
    path.join(outDir, "results.json"),
    JSON.stringify({ outDir, report, siteStats, failure }, null, 2),
  );
  await browser?.close().catch(() => {});
  for (const { child } of [...children].reverse()) child.kill("SIGTERM");
  site.closeAllConnections();
  modelProxy.closeAllConnections();
  await Promise.all([new Promise((r) => site.close(r)), new Promise((r) => modelProxy.close(r))]);
  const killer = setTimeout(() => {
    for (const { child } of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }, 5000);
  killer.unref();
}
