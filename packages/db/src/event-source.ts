// The only writes the insert-only `brokk_event_source` account can make.
// They never read: no RETURNING, and ON CONFLICT without a conflict target,
// so PostgreSQL needs no SELECT right to skip a duplicate.
import { sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { events, heartbeats, type NewEvent } from "./schema/events.js";

/** Inserts one event. A second insert with the same (integration, account, externalId) is ignored. */
export async function insertEvent(
  db: Database,
  event: NewEvent,
): Promise<void> {
  await db.insert(events).values(event).onConflictDoNothing();
}

/** Inserts many events in one statement; duplicates are ignored. */
export async function insertEvents(
  db: Database,
  rows: NewEvent[],
): Promise<void> {
  if (rows.length === 0) return;
  await db.insert(events).values(rows).onConflictDoNothing();
}

/** Writes one heartbeat row for one account; `at` defaults to the database's now(). */
export async function insertHeartbeat(
  db: Database,
  integration: string,
  account: string,
  at?: Date,
): Promise<void> {
  await db
    .insert(heartbeats)
    .values({ integration, account, at: at ?? sql`now()` });
}
