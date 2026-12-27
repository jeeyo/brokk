// Events and the connection log. Event sources write here with the
// insert-only `brokk_event_source` account; only brokk-core reads.
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  pgTable,
  text,
  timestamptz,
  uniqueIndex,
  uuid,
} from "./columns.js";

export const EVENT_KINDS = [
  "text",
  "image",
  "sticker",
  "audio",
  "video",
  "file",
  "location",
  "other",
  /** Arrived but could not be decrypted (Phase 2). */
  "unreadable",
  /** A marker: the sender unsent the message named by `editOf` (Phase 2). */
  "unsend",
  /** A feed article (Phase 10, FreshRSS): the body is title, link and text. */
  "article",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** Phase 10: `feed`, a FreshRSS feed (its "chat"). */
export const CHAT_KINDS = ["group", "direct", "feed"] as const;
export type ChatKind = (typeof CHAT_KINDS)[number];

export const events = pgTable(
  "events",
  {
    seq: bigint("seq", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    integration: text("integration").notNull(),
    /**
     * Phase 11: the brokk user whose sign-in this came from (their id). No
     * foreign key: an event source writes with an insert-only login and
     * must never fail on a user deleted while it holds events; brokk-core
     * deletes a user's events with the user.
     */
    account: uuid("account").notNull(),
    externalId: text("external_id").notNull(),
    chatId: text("chat_id").notNull(),
    chatKind: text("chat_kind").$type<ChatKind>().notNull(),
    chatName: text("chat_name"),
    senderId: text("sender_id").notNull(),
    senderName: text("sender_name"),
    /** The account's own message, from any device (Phase 2). */
    fromOwner: boolean("from_owner").notNull().default(false),
    /** The message mentions the owner's account (Phase 2). */
    mentionsOwner: boolean("mentions_owner").notNull().default(false),
    /** For an edit or an unsend marker: the original message's id (Phase 2). */
    editOf: text("edit_of"),
    kind: text("kind").$type<EventKind>().notNull(),
    body: text("body"),
    mediaRef: text("media_ref"),
    sentAt: timestamptz("sent_at").notNull(),
    storedAt: timestamptz("stored_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    uniqueIndex("events_integration_account_external_id_key").on(
      t.integration,
      t.account,
      t.externalId,
    ),
    index("events_integration_account_chat_id_sent_at_idx").on(
      t.integration,
      t.account,
      t.chatId,
      t.sentAt,
    ),
    index("events_stored_at_idx").on(t.storedAt),
    index("events_integration_account_edit_of_idx")
      .on(t.integration, t.account, t.editOf)
      .where(sql`${t.editOf} is not null`),
  ],
);

export const heartbeats = pgTable(
  "heartbeats",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    integration: text("integration").notNull(),
    /** Phase 11: whose sign-in is connected (a user id; no foreign key, as for events). */
    account: uuid("account").notNull(),
    at: timestamptz("at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    index("heartbeats_integration_account_at_idx").on(
      t.integration,
      t.account,
      t.at,
    ),
  ],
);

export type EventRow = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;
export type HeartbeatRow = typeof heartbeats.$inferSelect;
