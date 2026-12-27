// Web Push (Phase 6): the browsers that receive notifications, and the marks
// that make each system push send once.
import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamptz, uuid } from "./columns.js";
import { users } from "./users.js";

export const PUSH_KINDS = [
  "alert",
  "disconnect",
  "pause",
  "test",
  "message",
] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
export const PUSH_LABEL_MAX = 60;
export const PUSH_ENDPOINT_MAX = 2000;

export const pushSubscriptions = pgTable("push_subscriptions", {
  id: uuid("id")
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  /** Phase 11: the user whose browser it is. */
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Never logged. */
  endpoint: text("endpoint")
    .notNull()
    .unique("push_subscriptions_endpoint_key"),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  /** What the web UI calls the device, at most 60 characters. */
  label: text("label"),
  createdAt: timestamptz("created_at")
    .notNull()
    .default(sql`now()`),
  lastSuccessAt: timestamptz("last_success_at"),
  lastFailureAt: timestamptz("last_failure_at"),
  disabledAt: timestamptz("disabled_at"),
  failureCount: integer("failure_count").notNull().default(0),
});

export const pushMarks = pgTable(
  "push_marks",
  {
    /** `disconnect:<integration>:<start ISO>` or `pause:<timer|trigger>:<id>:<paused_at ISO>`. */
    key: text("key").primaryKey(),
    sentAt: timestamptz("sent_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [index("push_marks_sent_at_idx").on(t.sentAt)],
);

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscription = typeof pushSubscriptions.$inferInsert;
export type PushMarkRow = typeof pushMarks.$inferSelect;
