import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function files(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (["node_modules", "dist", ".data"].includes(entry.name)) return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}
const source = ["apps", "packages", "tests", "scripts"].flatMap(files);
const exports = new Map();
for (const path of source.filter((p) => /^(apps|packages)\/[^/]+\/package.json$/.test(p))) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  for (const [key, target] of Object.entries(
    typeof manifest.exports === "string" ? { ".": manifest.exports } : (manifest.exports ?? {}),
  )) {
    assert.ok(existsSync(join(dirname(path), target)), `${path}: missing export ${target}`);
    exports.set(`${manifest.name}${key === "." ? "" : key.slice(1)}`, target);
  }
}
const tests = ["scripts/test-local.mjs", "scripts/test-desktop.mjs", "scripts/test-ui.mjs"]
  .map((p) => readFileSync(p, "utf8"))
  .join("\n");
for (const path of source.filter((p) => /\.(?:ts|tsx|cts|mjs)$/.test(p))) {
  const text = readFileSync(path, "utf8");
  if (/\.test\.(?:ts|mjs)$/.test(path))
    assert.ok(tests.includes(`"${path}"`), `${path}: not in local regression suites`);
  for (const match of text.matchAll(/(?:from\s+|import\s*\(?\s*)["']([^"']+)["']/g)) {
    const name = match[1];
    if (name.startsWith("@pba/")) assert.ok(exports.has(name), `${path}: unknown package boundary ${name}`);
    if (name.startsWith("."))
      assert.ok(existsSync(resolve(dirname(path), name)), `${path}: missing import ${name}`);
    if (path.startsWith("packages/agent/src/")) {
      assert.doesNotMatch(
        name,
        /playwright|@pba\/(browser|persistence|runtime)|temporal|apps\//,
        `${path}: Agent must use ports`,
      );
    }
    if (path === "apps/worker/src/workbench/workflow.ts")
      assert.equal(name, "@temporalio/workflow", "workflow must remain deterministic");
  }
}
for (const path of [
  "apps/api/src/main.ts",
  "apps/browser-worker/src/main.ts",
  "apps/worker/src/workflows",
  "apps/worker/src/activities",
  "packages/agent/src/runtime",
  "packages/contracts/src/runtime",
  "apps/web/src/agent-app.tsx",
  "apps/web/src/task-history.tsx",
]) {
  // Empty retired directories are harmless; executable files are not.
  assert.ok(!existsSync(path) || readdirSafe(path).length === 0, `${path}: retired execution path returned`);
}
function readdirSafe(path) {
  try {
    return files(path);
  } catch {
    return [path];
  }
}
for (const path of ["README.md", ...files("docs"), ...source.filter((p) => p.endsWith("README.md"))].filter(
  (p) => p.endsWith(".md"),
)) {
  const text = readFileSync(path, "utf8");
  for (const match of text.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
    const target = match[1];
    if (/^(?:https?:|mailto:|\/)/.test(target)) continue;
    assert.ok(existsSync(resolve(dirname(path), target)), `${path}: broken link ${target}`);
  }
}
console.log("PASS: current exports, dependency boundaries, test registration and local document links.");
