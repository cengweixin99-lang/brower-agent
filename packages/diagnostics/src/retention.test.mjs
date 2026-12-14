import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pruneTraces } from "./retention.mjs";

async function setup(work) {
  const dir = await mkdtemp(join(tmpdir(), "pba-retention-"));
  const now = Date.now();
  const make = async (ageDays, pid = 2147483647, suffix = "") => {
    const name = `worker-${pid}-${randomUUID()}.jsonl${suffix}`;
    await writeFile(join(dir, name), "1234567890");
    await utimes(join(dir, name), new Date(now - ageDays * 86400000), new Date(now - ageDays * 86400000));
    return name;
  };
  try {
    await work({ dir, now, make });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
test("retention previews first, applies age and capacity oldest-first, and protects live/fresh/unknown/symlink files", async () => {
  await setup(async ({ dir, now, make }) => {
    const old = await make(10, 2147483647, ".1");
    const capacity = await make(2);
    const live = await make(20, process.pid);
    const fresh = await make(0);
    await writeFile(join(dir, "notes.jsonl"), "do not delete");
    const link = `worker-2147483647-${randomUUID()}.jsonl`;
    await symlink(join(dir, "notes.jsonl"), join(dir, link));
    const options = { now, maxAgeDays: 7, maxBytes: 20 };
    const preview = await pruneTraces(dir, options);
    assert.equal(preview.mode, "dry_run");
    assert.deepEqual(
      preview.files.map((f) => [f.file, f.reason]),
      [
        [old, "age"],
        [capacity, "capacity"],
      ],
    );
    assert.equal((await readdir(dir)).length, 6);
    assert.equal(preview.protectedFiles, 2);
    const applied = await pruneTraces(dir, { ...options, apply: true });
    assert.ok(applied.files.every((f) => f.status === "deleted"));
    assert.equal(applied.estimatedRemainingBytes, 20);
    for (const file of [live, fresh, link, "notes.jsonl"]) assert.ok((await readdir(dir)).includes(file));
    assert.equal(await readFile(join(dir, "notes.jsonl"), "utf8"), "do not delete");
    assert.equal((await pruneTraces(dir, { ...options, maxBytes: 1 })).capacitySatisfied, false);
  });
});
test("retention rechecks live ownership and refuses symlink directories or invalid limits", async () => {
  await setup(async ({ dir, now, make }) => {
    const file = await make(10);
    let probes = 0;
    const report = await pruneTraces(dir, { now, apply: true, isAlive: () => ++probes > 1 });
    assert.equal(report.files[0].status, "protected_on_recheck");
    assert.equal(report.capacitySatisfied, null, "changed/protected candidates make capacity uncertain");
    assert.ok((await readdir(dir)).includes(file));
    for (const options of [
      { maxAgeDays: 0 },
      { maxAgeDays: Number.NaN },
      { maxBytes: -1 },
      { maxBytes: Infinity },
    ])
      await assert.rejects(pruneTraces(dir, options));
    const link = join(dir, "link");
    await symlink(dir, link);
    await assert.rejects(pruneTraces(link), /real directory/);
  });
});
test("files modified during maintenance are retained rather than deleted from a stale plan", async () => {
  await setup(async ({ dir, make }) => {
    await make(10);
    const changed = await make(9);
    let probes = 0;
    const report = await pruneTraces(dir, {
      apply: true,
      isAlive: () => {
        if (++probes === 3) writeFileSync(join(dir, changed), "new file content");
        return false;
      },
    });
    assert.equal(report.files.find((file) => file.file === changed).status, "protected_on_recheck");
    assert.equal(await readFile(join(dir, changed), "utf8"), "new file content");
    assert.equal(report.capacitySatisfied, null);
  });
});

test("CLI retention requires explicit apply and cannot be confused with a run filter", async () => {
  await setup(async ({ dir, make }) => {
    const file = await make(10);
    const run = (...args) =>
      JSON.parse(
        execFileSync(process.execPath, ["scripts/diagnose.mjs", "--dir", dir, "--json", ...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
    assert.equal(run("--prune").mode, "dry_run");
    assert.ok((await readdir(dir)).includes(file));
    assert.throws(() => run("--apply"));
    assert.throws(() => run("--prune", "--run", "example"));
    assert.equal(run("--prune", "--apply").files[0].status, "deleted");
  });
});
