// Native ESM entry: also usable by Electron without TypeScript runtime loading.
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const instance = randomUUID();
let sequence = 0;
let warned = false;
let writeFailures = 0;
export function traceDirectory() {
  return resolve(
    process.env.PBA_TRACE_DIR ??
      join(process.env.PBA_DESKTOP_DATA_DIR ?? ".data/workbench-desktop", "diagnostics"),
  );
}
// Entries must be sanitized by the producer. Never pass request bodies or errors here.
export function appendTrace(service, entry) {
  if (process.env.PBA_TRACE_ENABLED === "false") return;
  try {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(service)) return;
    const directory = traceDirectory();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, `${service}-${process.pid}-${instance}.jsonl`);
    try {
      if (statSync(file).size >= 8 * 1024 * 1024) renameSync(file, `${file}.1`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const append = (value) =>
      appendFileSync(
        file,
        `${JSON.stringify({ ...value, version: 1, time: new Date().toISOString(), processInstanceId: instance, sequence: ++sequence, service })}\n`,
        { mode: 0o600 },
      );
    append(entry);
    if (writeFailures) {
      // Process-wide recovery notice, deliberately not assigned to this Run.
      append({
        traceId: randomUUID(),
        spanId: randomUUID(),
        event: "diagnostics.recovered",
        status: "info",
        attributes: { writeFailures },
      });
      writeFailures = 0;
    }
  } catch {
    writeFailures++;
    if (!warned) {
      warned = true;
      console.warn("Diagnostics unavailable; execution continues without trace persistence.");
    }
  }
}
