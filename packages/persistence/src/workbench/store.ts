import { type Records, RuntimeError, validateRecord } from "@pba/contracts/workbench";
import { context, correlation, emit, errorFields, newContext, span } from "@pba/diagnostics";
import type { RuntimeStore, Transaction } from "@pba/runtime";
import { Pool, type PoolClient } from "pg";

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
class PgTransaction implements Transaction {
  readonly client: PoolClient;
  readonly workspace: string;
  constructor(client: PoolClient, workspace: string) {
    this.client = client;
    this.workspace = workspace;
  }
  async get<K extends keyof Records>(table: K, id: string): Promise<Records[K] | null> {
    const result = await traced(`db.get.${table}`, () =>
      this.client.query<{ data: Records[K] }>(`SELECT data FROM ${table} WHERE workspace_id=$1 AND id=$2`, [
        this.workspace,
        id,
      ]),
    );
    return result.rows[0]?.data ?? null;
  }
  async list<K extends keyof Records>(table: K): Promise<Records[K][]> {
    const result = await traced(`db.list.${table}`, () =>
      this.client.query<{ data: Records[K] }>(
        `SELECT data FROM ${table} WHERE workspace_id=$1 ORDER BY ordinal`,
        [this.workspace],
      ),
    );
    return result.rows.map((r) => r.data);
  }
  async put<K extends keyof Records>(table: K, value: Records[K]): Promise<void> {
    validateRecord(table, value);
    if (value.workspaceId !== this.workspace) throw new RuntimeError("workspace_mismatch", 403);
    const scope = context();
    const data =
      table === "outbox" && scope && !("trace" in value)
        ? { ...value, trace: { traceId: scope.traceId, spanId: scope.spanId } }
        : value;
    await traced(`db.put.${table}`, () =>
      this.client.query(
        `INSERT INTO ${table}(workspace_id,id,data) VALUES($1,$2,$3) ON CONFLICT(workspace_id,id) DO UPDATE SET data=EXCLUDED.data`,
        [this.workspace, value.id, JSON.stringify(data)],
      ),
    );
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
    const result = await traced(`db.delete.${table}`, () =>
      this.client.query(`DELETE FROM ${table} WHERE workspace_id=$1 AND id=$2`, [this.workspace, id]),
    );
    return (result.rowCount ?? 0) > 0;
  }
}
export class WorkbenchStore implements RuntimeStore {
  readonly pool: Pool;
  readonly schema: string;
  constructor(connectionString: string, schema: string) {
    if (!/^wb_[a-z0-9_]{1,45}$/.test(schema))
      throw new Error("Use an isolated wb_ schema; public and legacy schemas are forbidden");
    this.schema = schema;
    this.pool = new Pool({
      connectionString,
      max: 8,
      application_name: `workbench/${schema}/${process.pid}`,
      connectionTimeoutMillis: 5000,
      // A frozen executor must not hold the workspace advisory transaction lock
      // forever. Native calls are independently bounded to five seconds.
      // Release the holder before the lock-wait/client deadlines; equal 10s
      // deadlines race and can turn a recoverable worker freeze into an API 500.
      options: `-c search_path=${schema} -c idle_in_transaction_session_timeout=7500 -c lock_timeout=10000 -c statement_timeout=20000`,
    });
    this.pool.on("error", (error) => {
      emit("persistence", "db.pool", "error", errorFields(error), context() ?? newContext());
      console.warn("Workbench database connection lost; idle client removed");
    });
  }
  async initialize(): Promise<void> {
    await this.inTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [this.schema]);
      const existing = await client.query("SELECT 1 FROM information_schema.schemata WHERE schema_name=$1", [
        this.schema,
      ]);
      if (existing.rowCount) {
        const marker = await client.query("SELECT to_regclass($1) AS marker", [
          `${this.schema}.workbench_schema`,
        ]);
        if (!marker.rows[0]?.marker) throw new Error("Refusing to initialize a non-workbench schema");
        const version = await client.query("SELECT version FROM workbench_schema");
        if (version.rows[0]?.version === 1) {
          await client.query("UPDATE runs SET data = data || '{\"control\":null}'::jsonb");
          await client.query(
            "ALTER TABLE workbench_schema DROP CONSTRAINT workbench_schema_version_check; UPDATE workbench_schema SET version=2; ALTER TABLE workbench_schema ADD CHECK(version=2)",
          );
        } else if (![2, 3, 4, 5, 6, 7].includes(version.rows[0]?.version))
          throw new Error("Unsupported workbench schema");
      } else {
        await client.query(`CREATE SCHEMA ${this.schema}`);
        await client.query(
          "CREATE TABLE workbench_schema(version integer PRIMARY KEY CHECK(version=2)); INSERT INTO workbench_schema VALUES(2)",
        );
        // One bounded entity per row. Messages, actions and checkpoints are separate,
        // with relational identity/ownership and database-enforced cross-owner FKs.
        for (const table of tables) {
          const links = Object.entries(references[table] ?? {})
            .map(
              ([field, target]) =>
                `, "${field}" uuid GENERATED ALWAYS AS ((data->>'${field}')::uuid) STORED, FOREIGN KEY(workspace_id,"${field}") REFERENCES ${target}(workspace_id,id) DEFERRABLE INITIALLY DEFERRED`,
            )
            .join("");
          await client.query(
            `CREATE TABLE ${table}(workspace_id uuid NOT NULL,id uuid NOT NULL,ordinal bigserial UNIQUE,data jsonb NOT NULL,CHECK(data->>'id'=id::text AND data->>'workspaceId'=workspace_id::text),PRIMARY KEY(workspace_id,id) ${links})`,
          );
        }
        await client.query(
          'CREATE UNIQUE INDEX one_conversation_session ON conversations(workspace_id,"sessionId"); CREATE UNIQUE INDEX one_session_lease ON leases(workspace_id,"sessionId"); CREATE UNIQUE INDEX one_tool_action ON actions(workspace_id,"runId",(data->>\'toolCallId\')); CREATE UNIQUE INDEX message_sequence ON messages(workspace_id,"conversationId",((data->>\'sequence\')::integer)); CREATE UNIQUE INDEX event_version ON events(workspace_id,"conversationId",((data->>\'version\')::integer))',
        );
      }
      const schemaVersion = await client.query("SELECT version FROM workbench_schema");
      if (schemaVersion.rows[0]?.version === 2) {
        await client.query(
          `UPDATE actions SET data = '{"binding":null,"permission":null,"instructionSequence":0,"continuation":null,"replyPending":false}'::jsonb || data`,
        );
        await client.query(`UPDATE approvals SET data = '{"actorId":null}'::jsonb || data`);
        await client.query(`UPDATE reconciliations SET data = '{"source":"system"}'::jsonb || data`);
        await client.query(
          "ALTER TABLE workbench_schema DROP CONSTRAINT workbench_schema_version_check; UPDATE workbench_schema SET version=3; ALTER TABLE workbench_schema ADD CHECK(version=3)",
        );
      }
      if ((await client.query("SELECT version FROM workbench_schema")).rows[0]?.version === 3) {
        await client.query(
          `UPDATE sessions SET data = '{"instanceId":null,"recovery":"none","notice":null}'::jsonb || data`,
        );
        await client.query(`UPDATE runs SET data = '{"restoreCheckpoint":false}'::jsonb || data`);
        await client.query(
          "ALTER TABLE workbench_schema DROP CONSTRAINT workbench_schema_version_check; UPDATE workbench_schema SET version=4; ALTER TABLE workbench_schema ADD CHECK(version=4)",
        );
      }
      if ((await client.query("SELECT version FROM workbench_schema")).rows[0]?.version === 4) {
        for (const table of ["budgets", "modelCalls"]) {
          await client.query(
            `CREATE TABLE IF NOT EXISTS ${table}(workspace_id uuid NOT NULL,id uuid NOT NULL,ordinal bigserial UNIQUE,data jsonb NOT NULL,CHECK(data->>'id'=id::text AND data->>'workspaceId'=workspace_id::text),PRIMARY KEY(workspace_id,id), "runId" uuid GENERATED ALWAYS AS ((data->>'runId')::uuid) STORED, FOREIGN KEY(workspace_id,"runId") REFERENCES runs(workspace_id,id) DEFERRABLE INITIALLY DEFERRED)`,
          );
        }
        await client.query(
          "ALTER TABLE workbench_schema DROP CONSTRAINT workbench_schema_version_check; UPDATE workbench_schema SET version=5; ALTER TABLE workbench_schema ADD CHECK(version=5)",
        );
      }
      if ((await client.query("SELECT version FROM workbench_schema")).rows[0]?.version === 5) {
        await client.query(
          `CREATE TABLE IF NOT EXISTS contexts(workspace_id uuid NOT NULL,id uuid NOT NULL,ordinal bigserial UNIQUE,data jsonb NOT NULL,CHECK(data->>'id'=id::text AND data->>'workspaceId'=workspace_id::text),PRIMARY KEY(workspace_id,id), "runId" uuid GENERATED ALWAYS AS ((data->>'runId')::uuid) STORED, FOREIGN KEY(workspace_id,"runId") REFERENCES runs(workspace_id,id) DEFERRABLE INITIALLY DEFERRED)`,
        );
        await client.query(
          "ALTER TABLE workbench_schema DROP CONSTRAINT workbench_schema_version_check; UPDATE workbench_schema SET version=6; ALTER TABLE workbench_schema ADD CHECK(version=6)",
        );
      }
      if ((await client.query("SELECT version FROM workbench_schema")).rows[0]?.version === 6) {
        await client.query(
          `CREATE TABLE IF NOT EXISTS scheduledTasks(workspace_id uuid NOT NULL,id uuid NOT NULL,ordinal bigserial UNIQUE,data jsonb NOT NULL,CHECK(data->>'id'=id::text AND data->>'workspaceId'=workspace_id::text),PRIMARY KEY(workspace_id,id))`,
        );
        await client.query(
          "ALTER TABLE workbench_schema DROP CONSTRAINT workbench_schema_version_check; UPDATE workbench_schema SET version=7; ALTER TABLE workbench_schema ADD CHECK(version=7)",
        );
      }
    });
  }
  async transaction<T>(workspaceId: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.inTransaction(async (client) => {
      await traced("db.lock", () =>
        client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [this.schema, workspaceId]),
      );
      return work(new PgTransaction(client, workspaceId));
    });
  }
  private inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return traced("db.transaction", async () => {
      const scope = context() ?? newContext();
      const client = await traced("db.connect", () => this.pool.connect());
      let connectionError: Error | undefined;
      let discard = false;
      // pg-pool removes its idle error listener while a client is checked out.
      // Socket/FATAL errors between queries must not become uncaught exceptions.
      // Capture the transaction scope: socket callbacks may belong to an older
      // borrower, not the current AsyncLocalStorage context.
      const lost = (error: Error) => {
        if (connectionError) return;
        connectionError = error;
        emit("persistence", "db.connection.lost", "error", errorFields(error), scope);
      };
      client.on("error", lost);
      try {
        await client.query("BEGIN");
        const result = await work(client);
        if (connectionError) throw connectionError;
        await traced("db.commit", () => client.query("COMMIT"));
        return result;
      } catch (error) {
        // Do not race/replay work: it can include external effects. If COMMIT
        // lost its acknowledgement, its outcome remains unconfirmed.
        if (!connectionError) {
          try {
            await traced("db.rollback", () => client.query("ROLLBACK"));
          } catch (rollbackError) {
            discard = true;
            emit("persistence", "db.rollback.failed", "error", errorFields(rollbackError), scope);
          }
        }
        throw error; // Preserve the operation error, including initialization.
      } finally {
        // release() reinstalls the pool's idle listener synchronously. Keep our
        // listener until then, and evict unusable/unclean connections explicitly.
        client.release(discard || connectionError !== undefined);
        client.removeListener("error", lost);
      }
    });
  }
  async close() {
    await this.pool.end();
  }
}
