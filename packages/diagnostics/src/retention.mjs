import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";

const managedName = /^[a-z][a-z0-9-]{0,31}-(\d+)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.jsonl(?:\.1)?$/;
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}
function same(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

// Explicit maintenance only: never delete from the latency-sensitive writer.
// Live processes, fresh files, symlinks and unrecognized names are always protected.
export async function pruneTraces(
  directory,
  { apply = false, maxAgeDays = 7, maxBytes = 256 * 1024 * 1024, now = Date.now(), isAlive = alive } = {},
) {
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0 || !Number.isSafeInteger(maxBytes) || maxBytes <= 0)
    throw new Error("Retention limits must be positive finite days and positive integer bytes");
  const root = await lstat(directory);
  if (!root.isDirectory() || root.isSymbolicLink())
    throw new Error("Retention requires a real directory, not a symlink");
  const files = [];
  let skipped = 0;
  let unavailable = 0;
  for (const name of await readdir(directory)) {
    const match = managedName.exec(name);
    if (!match) {
      skipped++;
      continue;
    }
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) {
      skipped++;
      continue;
    }
    try {
      const stat = await lstat(join(directory, name));
      if (!stat.isFile() || stat.isSymbolicLink()) {
        skipped++;
        continue;
      }
      files.push({ name, pid, stat, protected: now - stat.mtimeMs < 5 * 60000 || isAlive(pid) });
    } catch {
      unavailable++;
    }
  }
  files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.name.localeCompare(b.name));
  const beforeBytes = files.reduce((sum, file) => sum + file.stat.size, 0);
  let remaining = beforeBytes;
  const candidates = [];
  for (const file of files) {
    if (file.protected) continue;
    const expired = now - file.stat.mtimeMs > maxAgeDays * 86400000;
    if (!expired && remaining <= maxBytes) continue;
    candidates.push({ ...file, reason: expired ? "age" : "capacity" });
    remaining -= file.stat.size;
  }
  const results = [];
  let deletedBytes = 0;
  for (const file of candidates) {
    let status = "would_delete";
    if (apply) {
      try {
        // Recheck identity and process liveness immediately before deletion.
        const current = await lstat(join(directory, file.name));
        const currentRoot = await lstat(directory);
        if (
          !same(current, file.stat) ||
          !current.isFile() ||
          currentRoot.ino !== root.ino ||
          currentRoot.dev !== root.dev ||
          !currentRoot.isDirectory() ||
          currentRoot.isSymbolicLink() ||
          isAlive(file.pid)
        )
          status = "protected_on_recheck";
        else {
          await unlink(join(directory, file.name));
          status = "deleted";
          deletedBytes += file.stat.size;
        }
      } catch {
        status = "unavailable";
        unavailable++;
      }
    }
    results.push({ file: file.name, bytes: file.stat.size, reason: file.reason, status });
  }
  const afterBytes = apply ? beforeBytes - deletedBytes : remaining;
  return {
    mode: apply ? "apply" : "dry_run",
    maxAgeDays,
    maxBytes,
    beforeBytes,
    projectedBytes: remaining,
    estimatedRemainingBytes: apply ? afterBytes : beforeBytes,
    protectedFiles: files.filter((file) => file.protected).length,
    skippedFiles: skipped,
    unavailableFiles: unavailable,
    capacitySatisfied:
      unavailable || results.some((file) => file.status === "protected_on_recheck")
        ? null
        : afterBytes <= maxBytes,
    files: results,
    note: "Only recognized inactive trace files are eligible. Capacity is best-effort, excludes unknown files, and concurrent writers may change it. This operation permanently removes history; it is not a backup.",
  };
}
