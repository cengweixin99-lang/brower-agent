import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { traceIntegrity } from "../packages/diagnostics/src/insights.mjs";
import { createReport, validEvent } from "../packages/diagnostics/src/report.mjs";
import { pruneTraces } from "../packages/diagnostics/src/retention.mjs";
import { traceDirectory } from "../packages/diagnostics/src/sink.mjs";

const args = process.argv.slice(2);
const options = new Map();
const flags = ["--errors", "--json", "--summary", "--tree", "--prune", "--apply"];
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (
    !["--dir", "--run", "--trace", "--session", "--slow", "--max-age-days", "--max-mib", ...flags].includes(
      key,
    )
  )
    throw new Error(`Unknown option: ${key}`);
  if (flags.includes(key)) options.set(key, true);
  else {
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value: ${key}`);
    options.set(key, value);
  }
}
const slow = options.has("--slow") ? Number(options.get("--slow")) : undefined;
if (slow !== undefined && (!Number.isFinite(slow) || slow < 0))
  throw new Error("--slow requires non-negative milliseconds");
const directory = resolve(options.get("--dir") ?? traceDirectory());
if (!options.has("--prune") && ["--apply", "--max-age-days", "--max-mib"].some((key) => options.has(key)))
  throw new Error("Retention flags require --prune");
if (options.has("--prune")) {
  if (
    ["--run", "--trace", "--session", "--slow", "--errors", "--summary", "--tree"].some((key) =>
      options.has(key),
    )
  )
    throw new Error("Retention is directory-wide; do not combine it with report filters");
  const result = await pruneTraces(directory, {
    apply: options.has("--apply"),
    maxAgeDays: Number(options.get("--max-age-days") ?? 7),
    maxBytes: Number(options.get("--max-mib") ?? 256) * 1024 * 1024,
  });
  console.log(
    options.has("--json")
      ? JSON.stringify(result, null, 2)
      : `Retention ${result.mode}: ${result.files.length} candidates; before=${result.beforeBytes} bytes; projected=${result.projectedBytes} bytes; protected=${result.protectedFiles}; capacity satisfied=${result.capacitySatisfied}\n${result.files.map((file) => `${file.status} ${file.file} ${file.bytes} bytes (${file.reason})`).join("\n")}\n${result.note}`,
  );
  process.exit(0);
}
const events = [];
let damaged = 0;
const unavailable = new Set();
let files;
try {
  files = await readdir(directory);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  console.error(`No trace directory: ${directory}`);
  process.exit(1);
}
async function fingerprint() {
  const result = new Map();
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (!["ENOENT", "EACCES", "EPERM"].includes(error.code)) throw error;
    unavailable.add("<directory>");
    return result;
  }
  for (const name of names.filter((name) => /\.jsonl(?:\.1)?$/.test(name))) {
    try {
      const stat = await lstat(join(directory, name));
      result.set(name, `${stat.ino}/${stat.size}/${stat.mtimeMs}`);
    } catch {
      result.set(name, "unavailable");
    }
  }
  return result;
}
const before = await fingerprint();
let writeFailures = 0;
// Two non-atomic streaming passes. Rotation/deletion is reported, not hidden.
async function scan(visit) {
  for (const name of files.filter((name) => /\.jsonl(?:\.1)?$/.test(name)).sort()) {
    try {
      if (!(await lstat(join(directory, name))).isFile()) {
        unavailable.add(name);
        continue;
      }
    } catch {
      unavailable.add(name);
      continue;
    }
    const input = createReadStream(join(directory, name));
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          damaged++;
          continue;
        }
        if (!validEvent(event)) {
          damaged++;
          continue;
        }
        visit(event);
      }
    } catch (error) {
      if (!["ENOENT", "EACCES", "EPERM", "EISDIR", "EIO"].includes(error.code)) throw error;
      unavailable.add(name);
    } finally {
      lines.close();
      input.destroy();
    }
  }
}
const traces = new Set();
await scan((event) => {
  if (
    event.event === "diagnostics.recovered" &&
    Number.isSafeInteger(event.attributes?.writeFailures) &&
    event.attributes.writeFailures > 0
  )
    writeFailures += event.attributes.writeFailures;
  if (
    (!options.has("--run") || event.runId === options.get("--run")) &&
    (!options.has("--trace") || event.traceId === options.get("--trace")) &&
    (!options.has("--session") || event.sessionId === options.get("--session"))
  )
    traces.add(event.traceId);
});
damaged = 0;
const builder = createReport();
await scan((event) => {
  if (!traces.has(event.traceId)) return;
  builder.add(event);
  if (
    (!options.has("--errors") || event.status === "error") &&
    (slow === undefined || event.durationMs >= slow)
  ) {
    events.push(event);
    if (events.length > 10000) events.shift();
  }
});
events.sort(
  (a, b) =>
    a.time.localeCompare(b.time) ||
    (a.processInstanceId === b.processInstanceId ? a.sequence - b.sequence : 0),
);
const after = await fingerprint();
const changedFiles = [...new Set([...before.keys(), ...after.keys()])].filter(
  (name) => before.get(name) !== after.get(name),
).length;
const report = {
  directory,
  ...builder.finish(),
  damagedLines: damaged,
  unavailableFiles: unavailable.size,
  changedFiles,
  writeFailures,
  displayed: events.length,
  events,
};
report.integrity = traceIntegrity(report, report);
if (options.has("--json")) console.log(JSON.stringify(report, null, 2));
else {
  console.log(
    `Trace directory: ${directory}\nEvents: ${report.total}; error events: ${report.errors}; incomplete spans: ${report.incomplete.length}; damaged lines: ${damaged}; unavailable files: ${unavailable.size}`,
  );
  for (const result of report.outcomes)
    console.log(
      `RUN ${result.runId} ${result.outcome ?? "unknown"}${result.reason ? ` (${result.reason})` : ""} [${result.source}]`,
    );
  console.log(`INTEGRITY ${report.integrity.status}: ${JSON.stringify(report.integrity.reasons)}`);
  console.log(report.integrity.assurance);
  for (const run of report.quality) {
    console.log(
      `QUALITY ${run.runId}: outcome=${run.outcome}${run.reason ? ` (${run.reason})` : ""}; provider attempts=${run.providerAttempts}; activity attempts=${run.activityAttempts}; dispatch spans=${run.dispatchSpans}; actions with receipts=${run.actionsWithReceipts}; latest action outcomes=${JSON.stringify(run.actionOutcomes)}; truncated contexts=${run.truncatedContexts}/${run.contexts}`,
    );
    if (run.lastBudgetRefusal)
      console.log(
        `  BUDGET REFUSAL ${JSON.stringify(run.lastBudgetRefusal)} (local estimate, not provider usage)`,
      );
    if (run.lastProviderContext)
      console.log(
        `  PROVIDER CONTEXT ${JSON.stringify(run.lastProviderContext)} (UTF-8 serialized bytes, not measured tokens)`,
      );
    if (run.progress)
      console.log(
        `  PROGRESS latest verified turns=${run.progress.verifiedTurnsLatest ?? "unknown"}; latest unchanged=${run.progress.unchangedLatest ?? "unknown"}; max unchanged observed=${run.progress.maxUnchangedObserved}`,
      );
    if (run.lastSuccessfulStage)
      console.log(
        `  LAST OBSERVED OK ${run.lastSuccessfulStage.event} span=${run.lastSuccessfulStage.spanId} (not task success)`,
      );
    for (const clue of run.clues)
      console.log(
        `  HINT ${clue.kind} [${clue.scope}]: ${clue.nextStep} evidence=${clue.evidence.map((e) => `${e.traceId}/${e.spanId}`).join(",")}`,
      );
  }
  console.log(
    "Quality counters describe retained observations, not model reasoning quality or unique physical effects. Hints are not proven causes.",
  );
  console.log("Stage timings (inclusive, overlapping; not additive; p95 from retained spans):");
  for (const s of report.timings.slice(0, 15))
    console.log(
      `  ${s.service} ${s.event}: n=${s.count} errors=${s.errors} total=${s.totalMs}ms mean=${s.meanMs}ms p95=${s.p95Ms}ms max=${s.maxMs}ms`,
    );
  for (const m of report.metrics)
    console.log(
      `METRIC ${m.service} ${m.event} ${m.name}: n=${m.count} mean=${m.mean} max=${m.max} total=${m.total}`,
    );
  for (const e of report.signals.slice(0, 12))
    console.log(
      `SIGNAL ${e.time} ${e.service} ${e.event} ${e.errorCode ?? e.errorType ?? ""} ${JSON.stringify(e.attributes ?? {})} span=${e.spanId}`,
    );
  if (options.has("--tree")) {
    console.log("Span hierarchy (time-ordered; indentation follows parentSpanId, not wall-clock causality):");
    for (const s of report.spans.filter(
      (s) =>
        (slow === undefined || s.durationMs >= slow) && (!options.has("--errors") || s.status === "error"),
    ))
      console.log(
        `${"  ".repeat(Math.min(s.depth, 20))}${s.service} ${s.event} ${s.status} ${s.durationMs ?? "?"}ms span=${s.spanId} parent=${s.parentSpanId ?? "-"}${s.attempt ? ` attempt=${s.attempt}` : ""}`,
      );
  } else if (!options.has("--summary")) {
    for (const e of events)
      console.log(
        `${e.time} ${e.service.padEnd(11)} ${e.status.padEnd(7)} ${e.event} ${e.durationMs === undefined ? "" : `${e.durationMs}ms`} run=${e.runId ?? "-"} trace=${e.traceId} span=${e.spanId} parent=${e.parentSpanId ?? "-"}${e.errorCode || e.errorType ? ` error=${e.errorCode ?? e.errorType}` : ""}${e.frames?.length ? ` at=${e.frames.join(",")}` : ""}${e.attributes ? ` ${JSON.stringify(e.attributes)}` : ""}`,
      );
  }
  for (const e of report.incomplete)
    console.log(
      `INCOMPLETE ${e.service} ${e.event} span=${e.spanId} (unknown; never proof that an action did not happen)`,
    );
  if (report.missingParents.length)
    console.log(
      `Missing parent spans: ${report.missingParents.length} (rotation, legacy traces or partial instrumentation).`,
    );
  if (report.limited)
    console.log(
      "Report metadata limit reached; narrow by --run/--trace. Counts cover scanned events; details may be partial.",
    );
  if (report.total > events.length && !options.has("--errors") && slow === undefined)
    console.log("Only the last 10000 scanned events are displayed; narrow by --run or --trace.");
}
