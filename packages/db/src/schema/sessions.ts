// The owner's login sessions. The cookie holds the id, signed.
import { sql } from "drizzle-orm";
import { pgTable, text, timestamptz, uuid } from "./columns.js";
import { users } from "./users.js";

export const sessions = pgTable("sessions", {
  id: uuid("id")
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  subject: text("subject").notNull(),
  /** Phase 11: who signed in. */
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** The name the login service gave at login; null if it gave none. */
  displayName: text("display_name"),
  createdAt: timestamptz("created_at")
    .notNull()
    .default(sql`now()`),
  expiresAt: timestamptz("expires_at").notNull(),
});

export type SessionRow = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
