import { readFile, writeFile } from "node:fs/promises";
import { runWorker } from "../../apps/worker/src/workbench/worker.ts";

// Test-only executable. The production entry never loads filesystem barriers.
const barrier = process.env.PBA_TEST_BARRIER;
if (
  !barrier ||
  !process.env.PBA_WORKBENCH_SCHEMA?.startsWith("wb_recovery_") ||
  process.env.PBA_ALLOW_MODEL_CALLS !== "false"
)
  throw new Error("isolated mock test required");
await runWorker(async (stage, runId, detail) => {
  const spec = (await readFile(barrier, "utf8")
    .then(JSON.parse)
    .catch(() => null)) as { stage: string; type: string; runId: string } | null;
  if (!spec || spec.stage !== stage || spec.runId !== runId) return;
  const message = detail as {
    type?: string;
    role?: string;
    content?: string | { type: string; arguments?: { action?: { type?: string } } }[];
  } | null;
  const blocks = typeof message?.content === "string" ? undefined : message?.content;
  const type = message?.type ?? blocks?.find((c) => c.type === "toolCall")?.arguments?.action?.type;
  if (spec.type !== "*" && spec.type !== type) return;
  await writeFile(`${barrier}.hit`, JSON.stringify({ stage, runId, type }));
  await new Promise<void>(() => {}); // The parent deliberately sends SIGKILL.
});
