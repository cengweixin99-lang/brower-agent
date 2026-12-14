import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// All suites are mock-only. No provider discovery or opt-in flag can enable paid calls here.
const root = fileURLToPath(new URL("../", import.meta.url));
const directory = `${root}.data/evals/acceptance-${Date.now()}-${randomUUID().slice(0, 8)}`;
await mkdir(directory, { recursive: true });
const suites = ["test:unit", "test:browser", "test:runtime", "test:recovery", "test:desktop", "test:ui"];
const results = [];
const startedAt = new Date().toISOString();
for (const suite of suites) {
  console.log(`Running ${suite}`);
  const started = Date.now();
  const logPath = `${directory}/${suite.replace(":", "-")}.log`;
  const log = createWriteStream(logPath);
  const child = spawn("pnpm", [suite], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PBA_MODEL_MODE: "mock",
      PBA_EXECUTION_MODE: "mock",
      PBA_ALLOW_MODEL_CALLS: "false",
      PBA_EVAL_REPORT_DIR: directory,
    },
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const exitCode = await new Promise((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", (code) => resolve(code ?? -1));
  });
  await new Promise((resolve) => log.end(resolve));
  results.push({ suite, passed: exitCode === 0, exitCode, elapsedMs: Date.now() - started, log: logPath });
  console.log(`${suite}: ${exitCode === 0 ? "PASS" : "FAIL"} (${logPath})`);
  await writeFile(`${directory}/progress.json`, JSON.stringify({ startedAt, results }, null, 2));
}
const passed = results.every((item) => item.passed);
const report = {
  schemaVersion: 1,
  mode: "mock-integration",
  autonomousCapability: "not_evaluated",
  startedAt,
  finishedAt: new Date().toISOString(),
  passed,
  providerCalls: 0,
  costUsd: 0,
  results,
};
await writeFile(`${directory}/acceptance.json`, JSON.stringify(report, null, 2));
await writeFile(`${root}.data/evals/latest.json`, JSON.stringify(report, null, 2));
console.log(`Mock acceptance ${passed ? "PASS" : "FAIL"}: ${directory}/acceptance.json`);
process.exitCode = passed ? 0 : 1;
