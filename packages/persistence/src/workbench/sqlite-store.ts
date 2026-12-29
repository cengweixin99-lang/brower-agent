import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { type Records, RuntimeError, validateRecord } from "@pba/contracts/workbench";
import { context, correlation, emit, errorFields, newContext, span } from "@pba/diagnostics";
import type { RuntimeStore, Transaction } from "@pba/runtime";

const SCHEMA_VERSION = 7;

function traced<T>(event: string, work: () => Promise<T>): Promise<T> {
  const query = /^db\.(get|list|put|delete)\./.test(event);
  return context() && (!query || process.env.PBA_TRACE_DB_QUERIES === "true")
    ? span("persistence", event, {}, work)
    : work();
}

const tables = [
  "profiles",
  "sessions",
  "conversations",
  "runs",
  "budgets",
  "modelCalls",
  "leases",
  "messages",
  "actions",
  "approvals",
  "reconciliations",
  "progress",
  "checkpoints",
  "contexts",
  "commands",
  "outbox",
  "events",
  "scheduledTasks",
] as const;

const tableSet = new Set<string>(tables);

const references: Partial<Record<keyof Records, Record<string, keyof Records>>> = {
  sessions: { profileId: "profiles" },
  conversations: { sessionId: "sessions" },
  runs: { conversationId: "conversations", sessionId: "sessions" },
  budgets: { runId: "runs" },
  modelCalls: { runId: "runs" },
  leases: { sessionId: "sessions", profileId: "profiles", runId: "runs" },
  messages: { conversationId: "conversations", runId: "runs" },
  actions: { runId: "runs", sessionId: "sessions" },
  approvals: { actionId: "actions" },
  reconciliations: { actionId: "actions" },
  progress: { runId: "runs" },
  checkpoints: { runId: "runs" },
  contexts: { runId: "runs" },
  outbox: { runId: "runs" },
  events: { conversationId: "conversations" },
};

interface TableStatements {
  get: StatementSync;
  list: StatementSync;
  put: StatementSync;
  delete: StatementSync;
}

class StatementCache {
  readonly db: DatabaseSync;
  private readonly cache = new Map<keyof Records, TableStatements>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  forTable<K extends keyof Records>(table: K): TableStatements {
    if (!tableSet.has(table)) throw new Error(`Unknown workbench table: ${String(table)}`);
    const existing = this.cache.get(table);
    if (existing) return existing;
    const prepared: TableStatements = {
      get: this.db.prepare(`SELECT data FROM "${table}" WHERE workspace_id = ? AND id = ?`),
      list: this.db.prepare(`SELECT data FROM "${table}" WHERE workspace_id = ? ORDER BY rowid`),
      put: this.db.prepare(
        `INSERT INTO "${table}"(workspace_id, id, data) VALUES(?, ?, ?) ON CONFLICT(workspace_id, id) DO UPDATE SET data = excluded.data`,
      ),
      delete: this.db.prepare(`DELETE FROM "${table}" WHERE workspace_id = ? AND id = ?`),
    };
    this.cache.set(table, prepared);
    return prepared;
  }

  clear(): void {
    this.cache.clear();
  }
}

class SqliteTransaction implements Transaction {
  readonly workspace: string;
  readonly statements: StatementCache;

  constructor(workspace: string, statements: StatementCache) {
    this.workspace = workspace;
    this.statements = statements;
  }

  async get<K extends keyof Records>(table: K, id: string): Promise<Records[K] | null> {
    return traced(`db.get.${table}`, async () => {
      const row = this.statements.forTable(table).get.get(this.workspace, id) as
        | { data?: unknown }
        | undefined;
      return typeof row?.data === "string" ? (JSON.parse(row.data) as Records[K]) : null;
    });
  }

  async list<K extends keyof Records>(table: K): Promise<Records[K][]> {
    return traced(`db.list.${table}`, async () => {
      const rows = this.statements.forTable(table).list.all(this.workspace) as { data?: unknown }[];
      const items: Records[K][] = [];
      for (const row of rows) {
        if (typeof row.data === "string") items.push(JSON.parse(row.data) as Records[K]);
      }
      return items;
    });
  }

  async put<K extends keyof Records>(table: K, value: Records[K]): Promise<void> {
    validateRecord(table, value);
    if (value.workspaceId !== this.workspace) throw new RuntimeError("workspace_mismatch", 403);
    const scope = context();
    const data =
      table === "outbox" && scope && !("trace" in value)
        ? { ...value, trace: { traceId: scope.traceId, spanId: scope.spanId } }
        : value;
    await traced(`db.put.${table}`, async () => {
      this.statements.forTable(table).put.run(this.workspace, value.id, JSON.stringify(data));
    });
    // This is a staged write; only db.commit confirms durable visibility.
    if (scope && (table === "runs" || table === "actions" || table === "sessions")) {
      const row = value as unknown as Record<string, unknown>;
      emit(
        "persistence",
        `record.staged.${table}`,
        "info",
        {
          attributes: {
            outcome: String(row.status ?? row.outcome ?? row.state ?? ""),
            reason: String(row.reason ?? ""),
          },
        },
        {
          ...scope,
          ...correlation(row),
          ...(table === "runs"
            ? { runId: value.id }
            : table === "actions"
              ? { actionId: value.id }
              : { sessionId: value.id }),
        },
      );
    }
  }

  async delete<K extends keyof Records>(table: K, id: string): Promise<boolean> {
    return traced(`db.delete.${table}`, async () => {
      const result = this.statements.forTable(table).delete.run(this.workspace, id);
      return Number(result.changes) > 0;
    });
  }
}

interface TxToken {
  readonly id: number;
  readonly workspaceId: string;
}

interface TxWaiter {
  readonly parent: TxToken | undefined;
  readonly resolve: () => void;
}

export class SqliteWorkbenchStore implements RuntimeStore {
  readonly filePath: string;
  readonly db: DatabaseSync;
  private readonly statements: StatementCache;
  private readonly txContext = new AsyncLocalStorage<TxToken>();
  private readonly activeStack: TxToken[] = [];
  private readonly waiters: TxWaiter[] = [];
  private nextTokenId = 0;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(filePath: string) {
    if (!filePath.trim()) throw new Error("SQLite file path must not be empty");
    this.filePath = filePath;
    if (filePath !== ":memory:" && !filePath.startsWith("file:")) {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    this.db = new DatabaseSync(filePath, {
      enableForeignKeyConstraints: true,
      timeout: 5000,
    });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.statements = new StatementCache(this.db);
  }

  async initialize(): Promise<void> {
    await this.runExclusive("__initialize__", async () => {
      const existingRows = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name?: unknown }[];
      const existingTables = new Set(
        existingRows.map((row) => row.name).filter((name): name is string => typeof name === "string"),
      );

      if (existingTables.size > 0) {
        if (!existingTables.has("workbench_schema")) {
          throw new Error("Refusing to initialize a non-workbench schema");
        }
        const versionRow = this.db.prepare("SELECT version FROM workbench_schema").get() as
          | { version?: unknown }
          | undefined;
        if (versionRow?.version === SCHEMA_VERSION) {
          return;
        }
        if (versionRow?.version === 6) {
          this.db.exec(
            [
              `CREATE TABLE IF NOT EXISTS "scheduledTasks" (workspace_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, CHECK(json_extract(data, '$.id') = id AND json_extract(data, '$.workspaceId') = workspace_id), PRIMARY KEY(workspace_id, id));`,
              `CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON "scheduledTasks"(workspace_id, json_extract(data, '$.enabled'), json_extract(data, '$.nextRunAt'));`,
              `DROP TABLE workbench_schema;`,
              `CREATE TABLE workbench_schema(version INTEGER PRIMARY KEY CHECK(version = ${SCHEMA_VERSION}));`,
              `INSERT INTO workbench_schema(version) VALUES (${SCHEMA_VERSION});`,
            ].join(" "),
          );
          return;
        }
        throw new Error("Unsupported workbench schema");
      }

      this.db.exec(
        `CREATE TABLE workbench_schema(version INTEGER PRIMARY KEY CHECK(version = ${SCHEMA_VERSION})); INSERT INTO workbench_schema(version) VALUES (${SCHEMA_VERSION});`,
      );

      // One bounded entity per row. Messages, actions and checkpoints are separate,
      // with relational identity/ownership and database-enforced cross-owner FKs.
      for (const table of tables) {
        const tableRefs = Object.entries(references[table] ?? {});
        const generatedColumns = tableRefs
          .map(([field]) => `, "${field}" TEXT GENERATED ALWAYS AS (json_extract(data, '$.${field}')) STORED`)
          .join("");
        const foreignKeys = tableRefs
          .map(
            ([field, target]) =>
              `, FOREIGN KEY(workspace_id, "${field}") REFERENCES "${target}"(workspace_id, id) DEFERRABLE INITIALLY DEFERRED`,
          )
          .join("");
        this.db.exec(
          `CREATE TABLE "${table}" (workspace_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL${generatedColumns}, CHECK(json_extract(data, '$.id') = id AND json_extract(data, '$.workspaceId') = workspace_id), PRIMARY KEY(workspace_id, id)${foreignKeys})`,
        );
      }

      this.db.exec(
        [
          'CREATE UNIQUE INDEX one_conversation_session ON conversations(workspace_id, "sessionId");',
          'CREATE UNIQUE INDEX one_session_lease ON leases(workspace_id, "sessionId");',
          `CREATE UNIQUE INDEX one_tool_action ON actions(workspace_id, "runId", json_extract(data, '$.toolCallId'));`,
          `CREATE UNIQUE INDEX message_sequence ON messages(workspace_id, "conversationId", CAST(json_extract(data, '$.sequence') AS INTEGER));`,
          `CREATE UNIQUE INDEX event_version ON events(workspace_id, "conversationId", CAST(json_extract(data, '$.version') AS INTEGER));`,
          `CREATE INDEX scheduled_tasks_due ON "scheduledTasks"(workspace_id, json_extract(data, '$.enabled'), json_extract(data, '$.nextRunAt'));`,
        ].join(" "),
      );
    });
  }

  async transaction<T>(workspaceId: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.runExclusive(workspaceId, () => work(new SqliteTransaction(workspaceId, this.statements)));
  }

  private async runExclusive<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    return traced("db.transaction", async () => {
      const scope = context() ?? newContext();
      const parent = this.txContext.getStore();
      const token = await this.acquireSlot(parent, workspaceId);
      const nested = parent !== undefined;
      const savepoint = `wb_sp_${token.id}`;
      try {
        if (nested) {
          this.db.exec(`SAVEPOINT ${savepoint}`);
        } else {
          this.db.exec("BEGIN IMMEDIATE");
        }
        const result = await this.txContext.run(token, work);
        await traced("db.commit", async () => {
          if (nested) {
            this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
          } else {
            this.db.exec("COMMIT");
          }
        });
        return result;
      } catch (error) {
        if (this.db.isOpen && this.db.isTransaction) {
          try {
            await traced("db.rollback", async () => {
              if (nested) {
                this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
              } else {
                this.db.exec("ROLLBACK");
              }
            });
          } catch (rollbackError) {
            emit("persistence", "db.rollback.failed", "error", errorFields(rollbackError), scope);
          }
        }
        throw error;
      } finally {
        this.releaseSlot(token);
      }
    });
  }

  private async acquireSlot(parent: TxToken | undefined, workspaceId: string): Promise<TxToken> {
    while (true) {
      if (this.closed || !this.db.isOpen) throw new Error("Workbench SQLite store is closed");
      if (this.activeStack.at(-1) === parent) {
        const token: TxToken = { id: ++this.nextTokenId, workspaceId };
        this.activeStack.push(token);
        return token;
      }
      await new Promise<void>((resolve) => {
        this.waiters.push({ parent, resolve });
      });
    }
  }

  private releaseSlot(token: TxToken): void {
    const popped = this.activeStack.pop();
    if (popped !== token) throw new Error("SQLite transaction stack corrupted");
    const top = this.activeStack.at(-1);
    const index = this.waiters.findIndex((waiter) => waiter.parent === top);
    if (index !== -1) {
      const [next] = this.waiters.splice(index, 1);
      next?.resolve();
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      if (this.closed) return;
      const token = await this.acquireSlot(undefined, "__close__");
      try {
        this.closed = true;
        this.statements.clear();
        if (this.db.isOpen) this.db.close();
      } finally {
        if (this.activeStack.at(-1) === token) this.activeStack.pop();
        while (this.waiters.length > 0) {
          this.waiters.shift()?.resolve();
        }
      }
    })();
    return this.closePromise;
  }
}
