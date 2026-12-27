// Opens the connection pool. Used by every app.
import { sql as dsql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { schema } from "./schema/index.js";

export type Database = PostgresJsDatabase<typeof schema>;

export interface DbOptions {
  /** Pool size. Default 10. */
  max?: number;
  /** Shown in pg_stat_activity. Default "brokk". */
  applicationName?: string;
}

export interface DbClient {
  /** Drizzle, with every table in `schema`. */
  db: Database;
  /** The underlying postgres.js pool, for raw SQL. */
  sql: postgres.Sql;
  /** Pool size from the options. */
  poolSize: number;
  /** Connections of this pool running a statement now, from pg_stat_activity. */
  poolInUse(): Promise<number>;
  close(): Promise<void>;
}

export function createDb(url: string, options: DbOptions = {}): DbClient {
  const max = options.max ?? 10;
  const applicationName = options.applicationName ?? "brokk";
  const sql = postgres(url, {
    max,
    connection: { application_name: applicationName },
    // Keep server notices (for example "relation already exists, skipping")
    // out of stdout; nothing may log outside @brokk/telemetry.
    onnotice: () => {},
  });
  const db = drizzle(sql, { schema });
  return {
    db,
    sql,
    poolSize: max,
    async poolInUse() {
      // The row for this query's own connection is left out.
      const rows = await db.execute<{ n: number }>(
        dsql`select count(*)::int as n from pg_stat_activity
             where application_name = ${applicationName}
               and state is not null and state <> 'idle'
               and pid <> pg_backend_pid()`,
      );
      return rows[0]?.n ?? 0;
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
}

/** `select 1`; false instead of throwing. For GET /healthz. */
export async function ping(client: DbClient): Promise<boolean> {
  try {
    await client.sql`select 1`;
    return true;
  } catch {
    return false;
  }
}
