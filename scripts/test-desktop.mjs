import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";

// Real native tabs, isolated profile, local fixtures and no model calls.
const require = createRequire(import.meta.url);
await mkdir(".data", { recursive: true });
const root = await mkdtemp(`${process.cwd()}/.data/desktop-test-`);
const ui = createServer((_request, response) =>
  response.end("<html><title>Desktop test</title>Local fixture</html>"),
);
await new Promise((resolve) => ui.listen(0, "127.0.0.1", resolve));
const probe = createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const cdpPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const env = {
  ...process.env,
  PBA_PROJECT_ROOT: root,
  PBA_DESKTOP_UI_URL: `http://127.0.0.1:${ui.address().port}`,
  PBA_DESKTOP_HOME_URL: `http://127.0.0.1:${ui.address().port}`,
  PBA_DESKTOP_CDP_PORT: String(cdpPort),
  PBA_BROWSER_MODE: "desktop",
  PBA_DESKTOP_BRIDGE_FILE: `${root}/.data/desktop-bridge.json`,
  PBA_ALLOW_MODEL_CALLS: "false",
  PBA_EXECUTION_MODE: "mock",
  PBA_MODEL_MODE: "mock",
};
delete env.ELECTRON_RUN_AS_NODE;
const log = createWriteStream(".data/desktop-test.log");
const desktop = spawn(require("electron"), [".data/desktop/main.js"], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
desktop.stdout.pipe(log);
desktop.stderr.pipe(log);
try {
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    ready = await readFile(env.PBA_DESKTOP_BRIDGE_FILE)
      .then(() => true)
      .catch(() => false);
    if (ready) break;
    if (desktop.exitCode !== null) throw new Error("Test desktop exited; see .data/desktop-test.log");
    await delay(100);
  }
  assert.ok(ready, "desktop bridge starts");
  for (const file of process.argv.length > 2
    ? process.argv.slice(2)
    : ["tests/workbench.test.ts", "tests/workbench-chatgpt.test.ts", "tests/workbench-progress.test.ts"]) {
    const tests = spawn(process.execPath, ["--env-file=.env", "--test", file], { env, stdio: "inherit" });
    const code = await new Promise((resolve) => tests.once("exit", resolve));
    assert.equal(code, 0, `${file}: native gateway regressions pass`);
  }
  assert.equal(desktop.exitCode, null, "closing agent sessions must preserve the desktop window");
  assert.doesNotMatch(
    await readFile(".data/desktop-test.log", "utf8"),
    /UnhandledPromiseRejection|Browser proxy cleanup failed/,
    "proxy cleanup must not access destroyed WebContents",
  );
} finally {
  desktop.kill("SIGTERM");
  if (desktop.exitCode === null && desktop.signalCode === null)
    await new Promise((resolve) => desktop.once("exit", resolve));
  ui.closeAllConnections();
  await new Promise((resolve) => ui.close(resolve));
  await rm(root, { recursive: true, force: true });
}
