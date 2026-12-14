import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { WorkbenchStore } from "../packages/persistence/src/workbench/store.ts";

await mkdir(".data", { recursive: true });
const data = await mkdtemp(`${process.cwd()}/.data/ui-test-`);
const schema = `wb_ui_${randomUUID().replaceAll("-", "")}`;
const probes = [];
const ports = [];
for (let i = 0; i < 5; i++) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  probes.push(server);
  ports.push(server.address().port);
}
await Promise.all(probes.map((server) => new Promise((resolve) => server.close(resolve))));
const env = {
  ...process.env,
  PBA_ALLOW_MODEL_CALLS: "false",
  PBA_MODEL_MODE: "mock",
  PBA_EXECUTION_MODE: "mock",
  PBA_DESKTOP_DATA_DIR: data,
  PBA_TEST_UI_DATA: data,
  PBA_WORKBENCH_SCHEMA: schema,
  PBA_WORKBENCH_QUEUE: schema,
  PBA_WORKBENCH_PROFILES: `${data}/profiles`,
  PBA_WORKBENCH_API_PORT: String(ports[0]),
  PBA_WORKBENCH_GATEWAY_PORT: String(ports[1]),
  PBA_WORKBENCH_WEB_PORT: String(ports[2]),
  PBA_DESKTOP_CDP_PORT: String(ports[3]),
  PBA_MOCK_PORT: String(ports[4]),
};
const log = createWriteStream(`${data}/launcher.log`);
const stack = spawn(process.execPath, ["scripts/workbench.mjs"], { env, stdio: ["ignore", "pipe", "pipe"] });
stack.stdout.pipe(log);
stack.stderr.pipe(log);
try {
  let ready = false;
  for (let i = 0; i < 200; i++) {
    ready = await fetch(`http://127.0.0.1:${ports[0]}/healthz`)
      .then((r) => r.ok)
      .catch(() => false);
    if (ready) break;
    if (stack.exitCode !== null) throw new Error(`Mock UI stack exited; see ${data}/launcher.log`);
    await delay(200);
  }
  assert.ok(ready, `Mock UI stack did not start; see ${data}/launcher.log`);
  const tests = spawn(
    process.execPath,
    [
      "--test",
      "--test-concurrency=1",
      "packages/browser/scripts/workbench-desktop.test.ts",
      "packages/browser/scripts/workbench-progress-ui.test.ts",
    ],
    { env, stdio: "inherit" },
  );
  const code = await new Promise((resolve, reject) => {
    tests.once("error", reject);
    tests.once("exit", resolve);
  });
  assert.equal(code, 0, `UI regressions; logs: ${data}`);
} finally {
  if (stack.exitCode === null && stack.signalCode === null) {
    const exited = new Promise((resolve) => stack.once("exit", resolve));
    stack.kill("SIGTERM");
    await exited;
  }
  const store = new WorkbenchStore(process.env.DATABASE_URL ?? "", schema);
  try {
    await store.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  } finally {
    await store.close();
  }
  // Only disposable test Profiles. Keep logs and screenshots for review.
  await rm(`${data}/.data`, { recursive: true, force: true });
  await rm(`${data}/profiles`, { recursive: true, force: true });
  log.end();
}
