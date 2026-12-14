import { qualityEvent, runInsights } from "./insights.mjs";

const MAX_SPANS = 50000;
const keyOf = (e) => `${e.traceId}/${e.spanId}`;
const order = (a, b) =>
  a.time.localeCompare(b.time) || (a.processInstanceId === b.processInstanceId ? a.sequence - b.sequence : 0);
export function validEvent(e) {
  return (
    e &&
    e.version === 1 &&
    ["traceId", "spanId", "time", "service", "event", "processInstanceId"].every(
      (k) => typeof e[k] === "string",
    ) &&
    Number.isFinite(Date.parse(e.time)) &&
    ["runId", "parentSpanId", "actionId", "errorCode"].every(
      (key) => e[key] === undefined || typeof e[key] === "string",
    ) &&
    (e.attributes === undefined ||
      (e.attributes !== null &&
        typeof e.attributes === "object" &&
        !Array.isArray(e.attributes) &&
        Object.values(e.attributes).every(
          (value) =>
            typeof value === "string" ||
            typeof value === "boolean" ||
            (typeof value === "number" && Number.isFinite(value) && value >= 0),
        ))) &&
    (e.frames === undefined ||
      (Array.isArray(e.frames) && e.frames.every((frame) => typeof frame === "string"))) &&
    ["started", "ok", "error", "info"].includes(e.status) &&
    Number.isSafeInteger(e.sequence) &&
    (e.durationMs === undefined || (Number.isFinite(e.durationMs) && e.durationMs >= 0))
  );
}
export function createReport() {
  const spans = new Map();
  const outcomes = new Map();
  const staged = new Map();
  const commits = new Map();
  const signals = [];
  const metrics = new Map();
  const quality = new Map();
  let total = 0;
  let errors = 0;
  let limited = false;
  function boundedSet(map, key, value) {
    if (map.size >= MAX_SPANS && !map.has(key)) {
      limited = true;
      return;
    }
    map.set(key, value);
  }
  function latest(map, key, value) {
    if (!map.has(key) || order(map.get(key), value) < 0) boundedSet(map, key, value);
  }
  return {
    add(e) {
      total++;
      if (qualityEvent(e))
        boundedSet(
          quality,
          `${e.processInstanceId}/${e.sequence}/${e.traceId}/${e.spanId}/${e.event}/${e.status}`,
          e,
        );
      for (const name of [
        "firstEventMs",
        "firstOutputMs",
        "waitMs",
        "inputTokens",
        "outputTokens",
        "characters",
        "elements",
      ]) {
        const value = e.attributes?.[name];
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
        const key = `${e.service}/${e.event}/${name}`;
        if (!metrics.has(key) && metrics.size >= 512) {
          limited = true;
          continue;
        }
        const metric = metrics.get(key) ?? {
          service: e.service,
          event: e.event,
          name,
          count: 0,
          total: 0,
          max: 0,
        };
        metric.count++;
        metric.total += value;
        metric.max = Math.max(metric.max, value);
        metrics.set(key, metric);
      }
      if (e.status === "error") errors++;
      if (
        e.status === "error" ||
        e.attributes?.outcome === "unknown" ||
        e.attributes?.outcome === "waiting" ||
        e.attributes?.warning
      ) {
        signals.push(e);
        if (signals.length > 1000) {
          signals.shift();
          limited = true;
        }
      }
      const key = keyOf(e);
      if (e.status === "started" || e.durationMs !== undefined) {
        let node = spans.get(key);
        if (!node) {
          node = {
            traceId: e.traceId,
            spanId: e.spanId,
            parentSpanId: e.parentSpanId,
            service: e.service,
            event: e.event,
            runId: e.runId,
            attempt: e.attempt,
          };
          boundedSet(spans, key, node);
        }
        if (e.status === "started") node.start = e;
        else node.end = e;
        node.runId ??= e.runId;
      }
      if (e.event === "db.commit" && e.status === "ok")
        boundedSet(commits, `${e.traceId}/${e.parentSpanId}`, e);
      if (e.event === "record.staged.runs" && e.runId) latest(staged, `${key}/${e.runId}`, e);
      if (e.event === "run.result" && e.runId) latest(outcomes, e.runId, { ...e, source: "run.result" });
    },
    finish() {
      for (const e of staged.values()) {
        const commit = commits.get(keyOf(e));
        if (commit) latest(outcomes, e.runId, { ...e, time: commit.time, source: "committed_record" });
      }
      const nodes = [...spans.values()];
      const stages = new Map();
      for (const node of nodes) {
        const end = node.end;
        if (!end) continue;
        const key = `${node.service} ${node.event}`;
        if (!stages.has(key))
          stages.set(key, { service: node.service, event: node.event, durations: [], errors: 0 });
        const stage = stages.get(key);
        stage.durations.push(end.durationMs);
        if (end.status === "error") stage.errors++;
      }
      const timings = [...stages.values()]
        .map(({ durations, ...stage }) => {
          durations.sort((a, b) => a - b);
          const sum = durations.reduce((a, b) => a + b, 0);
          return {
            ...stage,
            count: durations.length,
            totalMs: sum,
            meanMs: Math.round(sum / durations.length),
            p95Ms: durations[Math.max(0, Math.ceil(durations.length * 0.95) - 1)],
            maxMs: durations.at(-1),
          };
        })
        .sort((a, b) => b.totalMs - a.totalMs);
      const incomplete = nodes.filter((node) => node.start && !node.end).map((node) => node.start);
      const missingParents = nodes.filter(
        (node) => node.parentSpanId && !spans.has(`${node.traceId}/${node.parentSpanId}`),
      );
      const missingStarts = nodes.filter((node) => !node.start && node.end).map((node) => node.end);
      const cyclicParents = [];
      const ordered = nodes.sort((a, b) => order(a.start ?? a.end, b.start ?? b.end));
      signals.sort(order);
      return {
        total,
        errors,
        limited,
        incomplete,
        missingParents,
        missingStarts,
        cyclicParents,
        quality: runInsights([...quality.values()], [...outcomes.values()], nodes),
        timings,
        outcomes: [...outcomes.values()].map((e) => ({
          runId: e.runId,
          outcome: e.attributes?.outcome,
          reason: e.attributes?.reason,
          time: e.time,
          source: e.source,
        })),
        signals,
        metrics: [...metrics.values()].map((metric) => ({
          ...metric,
          mean: Math.round(metric.total / metric.count),
        })),
        spans: ordered.map((node) => {
          let parent = node.parentSpanId;
          let depth = 0;
          const seen = new Set([node.spanId]);
          while (parent && !seen.has(parent) && depth < 100) {
            seen.add(parent);
            const ancestor = spans.get(`${node.traceId}/${parent}`);
            if (!ancestor) {
              parent = undefined;
              break;
            }
            depth++;
            parent = ancestor.parentSpanId;
          }
          if (parent && seen.has(parent)) cyclicParents.push({ traceId: node.traceId, spanId: node.spanId });
          return {
            ...node,
            depth,
            start: undefined,
            end: undefined,
            time: (node.start ?? node.end).time,
            status: node.end?.status ?? "incomplete",
            durationMs: node.end?.durationMs,
          };
        }),
      };
    },
  };
}
