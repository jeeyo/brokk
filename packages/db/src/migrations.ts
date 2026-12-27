// Applies the generated SQL migrations in packages/db/migrations.
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

/** The migrations folder, next to `src/` and `dist/`. */
export const migrationsFolder = fileURLToPath(
  new URL("../migrations", import.meta.url),
);

/** Applies every migration not yet applied. Safe to run again. */
export async function runMigrations(url: string): Promise<void> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await migrate(drizzle(sql), { migrationsFolder });
  } finally {
    await sql.end({ timeout: 5 });
  }
}
