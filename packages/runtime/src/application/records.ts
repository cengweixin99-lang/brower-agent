import { type Records, RuntimeError } from "@pba/contracts/workbench";
import type { Transaction } from "../ports/store.ts";

export async function required<K extends keyof Records>(
  tx: Transaction,
  table: K,
  id: string,
): Promise<Records[K]> {
  const row = await tx.get(table, id);
  if (!row) throw new RuntimeError(`${table}_not_found`, 404);
  return row;
}
