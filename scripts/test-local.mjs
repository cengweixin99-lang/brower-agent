import { spawn } from "node:child_process";
import { loadEnvFile } from "node:process";

// One suite map. Neither .env nor a parent real-mode desktop can enable paid calls.
try {
  loadEnvFile(".env");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const groups = {
  unit: [
    "packages/diagnostics/src/diagnostics.test.ts",
    "packages/diagnostics/src/chain.test.ts",
    "packages/diagnostics/src/report.test.mjs",
    "packages/diagnostics/src/insights.test.mjs",
    "packages/diagnostics/src/retention.test.mjs",
    "tests/workbench-preview.test.ts",
    "tests/workbench-markdown.test.ts",
    "tests/workbench-activity.test.ts",
    "packages/agent/src/configuration.test.ts",
    "packages/agent/src/pi/provider.test.ts",
    "packages/agent/src/pi/workbench-context.test.ts",
    "packages/agent/src/pi/context-manager.test.ts",
    "packages/agent/src/pi/workbench-closeout.test.ts",
    "packages/agent/src/pi/workbench-meter.test.ts",
    "packages/agent/src/pi/workbench-stream.test.ts",
    "packages/contracts/src/observation/observation.test.ts",
    "packages/contracts/src/workbench/forms.test.ts",
    "packages/policy/src/workbench.test.ts",
    "packages/persistence/src/workbench/sqlite-store.test.ts",
    "packages/runtime/src/domain/schedule.test.ts",
    "packages/runtime/src/application/billing.test.ts",
    "packages/runtime/src/application/scheduler.test.ts",
    "packages/runtime/src/application/workspace-fs.test.ts",
    "apps/worker/src/workbench/local-orchestrator.test.ts",
    "apps/browser-worker/src/workbench/quarantine.test.ts",
    "apps/browser-worker/src/workbench/public-web.test.ts",
    "apps/browser-worker/src/workbench/reconnect.test.ts",
    "tests/desktop-protocol.test.ts",
    "tests/workbench-supervisor.test.mjs",
    "tests/workbench-workspaces.test.ts",
    "tests/workbench-scheduler.test.ts",
    "tests/workbench-handoff-resume.test.ts",
  ],
  browser: [
    "packages/browser/scripts/verified-fill.test.ts",
    "packages/browser/scripts/forms.test.ts",
    "packages/browser/scripts/recruit-form.test.ts",
    "packages/browser/scripts/promotion-dismissal.test.ts",
    "packages/browser/scripts/login-entry.test.ts",
    "packages/browser/scripts/observation-diagnostics.test.ts",
    "packages/browser/scripts/a11y-fusion.test.ts",
    "packages/browser/scripts/search-results.test.ts",
    "packages/browser/scripts/interaction-facts.test.ts",
    "packages/browser/scripts/chatgpt-page.test.ts",
    "packages/browser/scripts/pointer.test.ts",
    "packages/browser/scripts/scroll.test.ts",
    "packages/browser/scripts/workbench-startup.test.ts",
    "apps/browser-worker/src/workbench/tabs.test.ts",
    "tests/workbench-network.test.ts",
  ],
  runtime: [
    "tests/workbench-model-recovery.test.ts",
    "tests/workbench-forms.test.ts",
    "tests/workbench-sections.test.ts",
    "tests/workbench-database.test.ts",
    "tests/workbench-diagnostics.test.ts",
    "tests/workbench-input.test.ts",
    "tests/workbench-streaming.test.ts",
    "tests/workbench.test.ts",
    "tests/workbench-permissions.test.ts",
    "tests/workbench-billing.test.ts",
    "tests/workbench-chatgpt.test.ts",
    "tests/workbench-progress.test.ts",
    "tests/workbench-reading.test.ts",
    "tests/workbench-context.test.ts",
  ],
  recovery: [
    "apps/worker/scripts/workbench-lifecycle.test.ts",
    "tests/workbench-reconnect.test.ts",
    "apps/worker/scripts/workbench-recovery.test.ts",
    "apps/worker/scripts/workbench-browser-recovery.test.ts",
  ],
};
const selected = process.argv[2];
if (!selected || ![...Object.keys(groups), "desktop", "ui"].includes(selected))
  throw new Error(`Choose ${Object.keys(groups).join(", ")}, desktop or ui`);
const env = {
  ...process.env,
  PBA_ALLOW_MODEL_CALLS: "false",
  PBA_MODEL_MODE: "mock",
  PBA_EXECUTION_MODE: "mock",
  PBA_WORKBENCH_CHATGPT_ENABLED: "false",
  PBA_WORKBENCH_CHATGPT_CHAT_AUTHORIZED: "false",
};
// Empty values also prevent nested --env-file launches from restoring production keys.
// Test code constructs local providers explicitly.
for (const key of Object.keys(env)) if (/API_KEY|ACCESS_TOKEN|AUTH_TOKEN/.test(key)) env[key] = "";
delete env.PBA_DESKTOP_BRIDGE_FILE;
delete env.PBA_BROWSER_MODE;
async function run(args) {
  const child = spawn(process.execPath, args, { env, stdio: "inherit" });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code ?? 1));
  });
  if (code) process.exit(code);
}
// Recovery launches Electron too; never exercise an older compiled desktop.
if (["desktop", "ui", "recovery"].includes(selected))
  await run(["node_modules/typescript/lib/tsc.js", "-p", "apps/desktop/tsconfig.json"]);
if (selected === "desktop" || selected === "ui") {
  await run([selected === "desktop" ? "scripts/test-desktop.mjs" : "scripts/test-ui.mjs"]);
} else await run(["--test", "--test-concurrency=1", ...groups[selected]]);
