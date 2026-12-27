// A bot's outputs: feed posts and alerts (Phase 3). Views and push
// subscriptions are in views.ts and push.ts (Phase 6). Kept until the owner deletes them.
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  bigint,
  index,
  jsonb,
  pgTable,
  text,
  timestamptz,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import { requests } from "./requests.js";
import { runs } from "./runs.js";

/** One integration's line in a coverage stamp. Times are ISO 8601 with offset. */
export interface CoverageStampLine {
  integration: string;
  from: string;
  to: string;
  messages: number;
  chats: number;
  late: { count: number; sentFrom: string | null; sentTo: string | null };
  leftOut: number;
  disconnected: { from: string; to: string | null; ongoing: boolean }[];
}

/** The coverage stamp, stored in `coverage` columns. */
export interface CoverageStamp {
  version: 1;
  builtAt: string;
  /** True when the run has no `run_reads` row. */
  nothing: boolean;
  lines: CoverageStampLine[];
}

export const FEED_TEXT_MAX = 20000;
export const ALERT_TEXT_MAX = 4000;
export const DRAFT_REPLY_MAX = 2000;
export const ALERT_SOURCES_MAX = 50;
/** Phase 6: an alert's short title, the only run text a push carries. */
export const ALERT_TITLE_MAX = 80;

export const feedPosts = pgTable(
  "feed_posts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    /** Markdown. */
    text: text("text").notNull(),
    coverage: jsonb("coverage").$type<CoverageStamp>().notNull(),
    handoffRequestId: uuid("handoff_request_id").references(
      (): AnyPgColumn => requests.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    index("feed_posts_created_at_idx").on(t.createdAt),
    index("feed_posts_bot_id_created_at_idx").on(t.botId, t.createdAt),
    index("feed_posts_run_id_idx").on(t.runId),
  ],
);

export const alerts = pgTable(
  "alerts",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    /** Phase 6: a short title, at most 80 characters, or null. */
    title: text("title"),
    /** Markdown. */
    text: text("text").notNull(),
    draftReply: text("draft_reply"),
    sourceEventSeqs: bigint("source_event_seqs", { mode: "number" })
      .array()
      .notNull(),
    coverage: jsonb("coverage").$type<CoverageStamp>().notNull(),
    readAt: timestamptz("read_at"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    index("alerts_created_at_idx").on(t.createdAt),
    index("alerts_bot_id_created_at_idx").on(t.botId, t.createdAt),
    index("alerts_run_id_idx").on(t.runId),
  ],
);

export type FeedPostRow = typeof feedPosts.$inferSelect;
export type NewFeedPost = typeof feedPosts.$inferInsert;
export type AlertRow = typeof alerts.$inferSelect;
export type NewAlert = typeof alerts.$inferInsert;
