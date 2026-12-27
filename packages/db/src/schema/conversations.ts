// Owner conversations, their turns and checkpoints (Phase 3). Phase 9: one
// conversation per bot, a read marker, and turns that carry a feed post or an
// alert of a timer or trigger run.
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  index,
  integer,
  pgTable,
  text,
  timestamptz,
  unique,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import { alerts, feedPosts } from "./outputs.js";
import { requests } from "./requests.js";
import { runs } from "./runs.js";
import { views } from "./views.js";

/**
 * `mark` (Phase 9): a fixed line from brokk itself, such as where merged
 * conversations met or where the owner started fresh.
 */
export const TURN_ROLES = [
  "owner",
  "bot",
  "card",
  "note",
  "view",
  "mark",
] as const;
export type TurnRole = (typeof TURN_ROLES)[number];

export const CONVERSATION_TITLE_MAX = 60;
export const TURN_TEXT_MAX = 20000;
export const CHECKPOINT_TEXT_MAX = 8000;

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    title: text("title"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    lastTurnAt: timestamptz("last_turn_at"),
    /** Phase 9: the newest turn the owner has seen. */
    readSeq: integer("read_seq").notNull().default(0),
  },
  (t) => [unique("conversations_bot_id_key").on(t.botId)],
);

export const conversationTurns = pgTable(
  "conversation_turns",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** 1, 2, 3 ... within the conversation. */
    seq: integer("seq").notNull(),
    role: text("role").$type<TurnRole>().notNull(),
    text: text("text"),
    requestId: uuid("request_id").references((): AnyPgColumn => requests.id, {
      onDelete: "set null",
    }),
    runId: uuid("run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    /** Phase 6: the view of a `view` turn. */
    viewId: uuid("view_id").references((): AnyPgColumn => views.id, {
      onDelete: "set null",
    }),
    /** Phase 9: the feed post a timer or trigger run's `bot` turn shows. */
    feedPostId: uuid("feed_post_id").references(
      (): AnyPgColumn => feedPosts.id,
      { onDelete: "cascade" },
    ),
    /** Phase 9: the alert a timer or trigger run's `bot` turn shows. */
    alertId: uuid("alert_id").references((): AnyPgColumn => alerts.id, {
      onDelete: "cascade",
    }),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    unique("conversation_turns_conversation_id_seq_key").on(
      t.conversationId,
      t.seq,
    ),
  ],
);

export const conversationCheckpoints = pgTable(
  "conversation_checkpoints",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** The last turn (seq) the checkpoint covers. */
    throughSeq: integer("through_seq").notNull(),
    text: text("text").notNull(),
    runId: uuid("run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    index("conversation_checkpoints_conversation_id_through_seq_idx").on(
      t.conversationId,
      t.throughSeq,
    ),
  ],
);

export type ConversationRow = typeof conversations.$inferSelect;
export type NewConversation = typeof conversations.$inferInsert;
export type ConversationTurnRow = typeof conversationTurns.$inferSelect;
export type NewConversationTurn = typeof conversationTurns.$inferInsert;
export type ConversationCheckpointRow =
  typeof conversationCheckpoints.$inferSelect;
export type NewConversationCheckpoint =
  typeof conversationCheckpoints.$inferInsert;
