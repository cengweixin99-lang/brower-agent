import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { workbenchSite } from "../tests/fixtures/sites/workbench.ts";
import { superviseProcess } from "./supervise.mjs";

if (Number(process.versions.node.split(".")[0]) !== 24) throw new Error("Use Node 24");
const require = createRequire(import.meta.url);
const root = process.cwd();
const real = process.env.PBA_EXECUTION_MODE === "pi";
if (real && (process.env.PBA_MODEL_MODE !== "pi" || process.env.PBA_ALLOW_MODEL_CALLS !== "true"))
  throw new Error("Real model calls are disabled");
const data = process.env.PBA_DESKTOP_DATA_DIR ?? `${root}/.data/workbench-desktop`;
const apiPort = process.env.PBA_WORKBENCH_API_PORT ?? "34100";
const webPort = process.env.PBA_WORKBENCH_WEB_PORT ?? "5175";
await mkdir(data, { recursive: true });
const server = real ? null : workbenchSite().server;
if (server)
  await new Promise((resolve) =>
    server.listen(Number(process.env.PBA_MOCK_PORT ?? 34102), "127.0.0.1", resolve),
  );
const origin = server ? `http://127.0.0.1:${server.address().port}` : "";
const env = {
  ...process.env,
  PBA_WORKBENCH_SCHEMA: process.env.PBA_WORKBENCH_SCHEMA ?? "wb_local",
  PBA_WORKBENCH_QUEUE: process.env.PBA_WORKBENCH_SCHEMA ?? "wb_local",
  PBA_WORKBENCH_TOKEN: randomBytes(32).toString("hex"),
  PBA_MOCK_ORIGIN: origin,
  PBA_PROJECT_ROOT: data,
  PBA_TRACE_DIR: process.env.PBA_TRACE_DIR ?? `${data}/diagnostics`,
  PBA_DESKTOP_BRIDGE_FILE: `${data}/.data/desktop-bridge.json`,
  PBA_DESKTOP_UI_URL: `http://127.0.0.1:${webPort}/workbench`,
  PBA_WORKBENCH_WEB_PORT: webPort,
  PBA_DESKTOP_CDP_PORT: process.env.PBA_DESKTOP_CDP_PORT ?? "9433",
  PBA_DESKTOP_HOME_URL: real ? "https://www.bing.com/" : origin,
  PBA_EXECUTION_MODE: real ? "pi" : "mock",
  PBA_ALLOW_MODEL_CALLS: real ? "true" : "false",
  PBA_WORKBENCH_CHATGPT_ENABLED: real ? "true" : "false",
};
delete env.ELECTRON_RUN_AS_NODE;
const children = [];
let shuttingDown = false;
function launch(name, binary, args, cwd = root) {
  const child = spawn(binary, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const log = createWriteStream(`${data}/${name}.log`, { flags: "a" });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  children.push(child);
  return child;
}
function supervise(name, binary, args, normalCloseStops = false) {
  return superviseProcess(() => launch(name, binary, args), {
    stopping: () => shuttingDown,
    normalCloseStops,
    stop: (failed) => {
      if (failed) {
        console.error(`${name} repeatedly failed; stopping. Logs: ${data}/${name}.log`);
        process.exitCode = 1;
      }
      void stop();
    },
    report: (backoff) => {
      console.warn(`${name} exited; reconnecting in ${backoff}ms. Existing Profile is retained.`);
    },
  });
}
async function wait(check) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(200);
  }
  throw new Error(`Startup timed out; logs: ${data}`);
}
const healthy = (url) =>
  fetch(url, { signal: AbortSignal.timeout(1000) })
    .then((r) => r.ok)
    .catch(() => false);
let stopping;
let finish;
const stopped = new Promise((resolve) => {
  finish = resolve;
});
function stop() {
  shuttingDown = true;
  stopping ??= Promise.all(
    [...children].reverse().map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    }),
  ).then(() => {
    server?.closeAllConnections();
    server?.close();
    finish();
  });
  return stopping;
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
try {
  const compile = spawn(
    process.execPath,
    ["node_modules/typescript/lib/tsc.js", "-p", "apps/desktop/tsconfig.json"],
    { stdio: "inherit" },
  );
  if ((await new Promise((resolve) => compile.once("exit", resolve))) !== 0)
    throw new Error("Desktop build failed");
  if (await healthy(`http://127.0.0.1:${apiPort}/healthz`)) throw new Error("Workbench already running");
  launch(
    "web",
    process.execPath,
    [
      `${root}/apps/web/node_modules/vite/bin/vite.js`,
      "--host",
      "127.0.0.1",
      "--port",
      webPort,
      "--strictPort",
    ],
    `${root}/apps/web`,
  );
  await wait(() => healthy(`http://127.0.0.1:${webPort}/workbench`));
  const desktop = supervise("electron", require("electron"), [`${root}/.data/desktop/main.js`], true);
  await wait(async () => {
    try {
      return JSON.parse(await readFile(env.PBA_DESKTOP_BRIDGE_FILE, "utf8")).pid === desktop.child?.pid;
    } catch {
      return false;
    }
  });
  for (const [name, file] of [
    ["gateway", "browser-worker"],
    ["api", "api"],
    ["worker", "worker"],
  ])
    supervise(name, process.execPath, ["--env-file=.env", `apps/${file}/src/workbench/main.ts`]);
  await wait(() => healthy(`http://127.0.0.1:${apiPort}/healthz`));
  console.log(`Browse Agent ready (${real ? "real Pi model" : "mock model"}). Logs: ${data}`);
  await stopped;
  await stop();
} catch (error) {
  await stop();
  throw error;
}
