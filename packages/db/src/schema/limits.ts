// Phase 11 step 3: per-user limits and sandbox use. The model (one GPU) and
// the one sandbox are shared by every user; the admin sets each user's
// limits (a user with no row has the defaults, platform_state
// `user_limit_defaults`), and the run queue takes turns by user.
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgTable,
  timestamptz,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import { users } from "./users.js";

export const userLimits = pgTable(
  "user_limits",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Runs queued per day (the platform's time zone); past it a run is refused. */
    runsPerDay: integer("runs_per_day").notNull(),
    /** Attached files kept for the user's bots, in MiB. */
    attachmentMb: integer("attachment_mb").notNull(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    check("user_limits_runs_per_day", sql`${t.runsPerDay} >= 0`),
    check("user_limits_attachment_mb", sql`${t.attachmentMb} >= 0`),
  ],
);

/**
 * Each time a bot's sandbox was up: from `ready` until it left `ready`.
 * Written by a trigger on `sandboxes` (migration 0015), so every way a
 * sandbox starts or stops is counted. For the Usage view's sandbox minutes.
 */
export const sandboxUse = pgTable(
  "sandbox_use",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    botId: uuid("bot_id").references(() => bots.id, { onDelete: "set null" }),
    startedAt: timestamptz("started_at").notNull(),
    stoppedAt: timestamptz("stopped_at"),
  },
  (t) => [index("sandbox_use_user_started_idx").on(t.userId, t.startedAt)],
);
