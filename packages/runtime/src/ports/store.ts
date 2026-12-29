import type { Records } from "@pba/contracts/workbench";
export interface Transaction {
  get<K extends keyof Records>(table: K, id: string): Promise<Records[K] | null>;
  list<K extends keyof Records>(table: K): Promise<Records[K][]>;
  put<K extends keyof Records>(table: K, value: Records[K]): Promise<void>;
  delete<K extends keyof Records>(table: K, id: string): Promise<boolean>;
}
export interface RuntimeStore {
  transaction<T>(workspaceId: string, work: (tx: Transaction) => Promise<T>): Promise<T>;
}
