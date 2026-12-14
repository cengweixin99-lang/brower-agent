import path from "node:path";
import type { RuntimeStore } from "@pba/runtime";
import { SqliteWorkbenchStore } from "./sqlite-store.ts";
import { WorkbenchStore } from "./store.ts";

export { SqliteWorkbenchStore, WorkbenchStore };

export type ManagedWorkbenchStore = RuntimeStore & {
  initialize(): Promise<void>;
  close(): Promise<void>;
};

export function createWorkbenchStore(
  env: Record<string, string | undefined> = process.env,
  defaultSchema = "wb_local",
): ManagedWorkbenchStore {
  if (env.PBA_STORAGE_ENGINE === "sqlite") {
    const filePath =
      env.PBA_SQLITE_PATH || path.join(env.PBA_PROJECT_ROOT || process.cwd(), ".data/workbench.db");
    return new SqliteWorkbenchStore(filePath);
  }
  return new WorkbenchStore(env.DATABASE_URL ?? "", env.PBA_WORKBENCH_SCHEMA ?? defaultSchema);
}
