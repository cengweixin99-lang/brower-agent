import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { runGateway } from "../../apps/browser-worker/src/workbench/gateway.ts";

if (
  !process.env.PBA_WORKBENCH_SCHEMA?.startsWith("wb_reconnect_") ||
  process.env.PBA_ALLOW_MODEL_CALLS !== "false"
)
  throw new Error("Fault gateway is test-only");
const barrier = process.env.PBA_TEST_BARRIER;
if (!barrier) throw new Error("Missing test barrier");
await runGateway(async (stage, action) => {
  const value: unknown = await readFile(barrier, "utf8")
    .then(JSON.parse)
    .catch(() => null);
  if (
    !value ||
    typeof value !== "object" ||
    !("stage" in value) ||
    value.stage !== stage ||
    action.request.type !== "click"
  )
    return;
  await writeFile(`${barrier}.hit`, action.id);
  for (;;) await delay(1000);
});
