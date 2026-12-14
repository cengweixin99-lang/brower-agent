import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Used together with the PostgreSQL process lock. Losing a DB connection is not
// permission to replace a still-live local process (including SIGSTOP).
export async function claimLocalOwner(root: string, ownerId: string) {
  await mkdir(root, { recursive: true });
  const file = join(root, "gateway-owner.json");
  const previous = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (previous) {
    const value: unknown = JSON.parse(previous);
    if (!value || typeof value !== "object" || !("pid" in value) || !Number.isSafeInteger(value.pid))
      throw new Error("Invalid local owner record");
    let alive = true;
    try {
      process.kill(Number(value.pid), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      else throw error;
    }
    if (alive) throw new Error("Previous gateway process has not exited");
  }
  await writeFile(`${file}.tmp`, JSON.stringify({ pid: process.pid, ownerId }), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}
