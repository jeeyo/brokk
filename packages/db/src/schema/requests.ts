// Requests that wait for the owner: confirmation requests (Phase 3) and
// calendar proposals (Phase 5), in one table.
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamptz,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import { calendarItems } from "./calendar.js";
import { conversations } from "./conversations.js";
import type { CoverageStamp } from "./outputs.js";
import { runs } from "./runs.js";

export const REQUEST_KINDS = ["confirmation", "proposal"] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

/** Confirmation subjects. A proposal's subject is the integration (Phase 5). */
export const CONFIRMATION_SUBJECTS = [
  "timer",
  "trigger",
  "setting",
  "handoff",
  "shared_page", // Phase 4
  "instructions", // Phase 9: a bot's own instructions
  "name", // Phase 9: a bot's own name
  "grant", // Phase 9: a bot's own integration access
  "watch", // Phase 13
] as const;
export type ConfirmationSubject = (typeof CONFIRMATION_SUBJECTS)[number];

/** A calendar proposal's actions (Phase 5). Its subject is `caldav`. */
export const PROPOSAL_ACTIONS = [
  "create_event",
  "change_event",
  "delete_event",
  "create_task",
  "change_task",
  "delete_task",
] as const;
export type ProposalAction = (typeof PROPOSAL_ACTIONS)[number];

/** Every value `requests.action` may hold: Phase 3's, Phase 5's and a LINE message's. */
export const REQUEST_ACTIONS = [
  "create",
  "edit",
  "delete",
  "change",
  "handoff",
  ...PROPOSAL_ACTIONS,
  "send_message", // subject `line`
] as const;
export type RequestAction = (typeof REQUEST_ACTIONS)[number];

export const REQUEST_STATES = [
  "proposed",
  "approved",
  "executing",
  "done",
  "failed",
  "dismissed",
  "expired",
] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

export const REQUEST_FAILURES = [
  "changed_since",
  "target_missing",
  "invalid_now",
  "internal",
  // Phase 5: three attempts failed to reach the calendar server; left
  // `executing` by a restart.
  "unavailable",
  "interrupted",
  // Phase 9: a trigger confirmed before the access it needs.
  "needs_access",
  // A LINE message: the chat is no longer allowed; it may have been sent.
  "not_allowed",
  "unconfirmed",
  // LINE did not take the message; not sent.
  "refused",
  // The chat takes no encrypted messages, and the owner allows no others; not sent.
  "plain_only",
] as const;
export type RequestFailure = (typeof REQUEST_FAILURES)[number];

export const requests = pgTable(
  "requests",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    kind: text("kind").$type<RequestKind>().notNull(),
    subject: text("subject").notNull(),
    action: text("action").notNull(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    conversationId: uuid("conversation_id").references(
      (): AnyPgColumn => conversations.id,
      { onDelete: "set null" },
    ),
    relayConversationId: uuid("relay_conversation_id").references(
      (): AnyPgColumn => conversations.id,
      { onDelete: "set null" },
    ),
    /** The timer, trigger or bot it changes. No reference: it may be any of them. */
    targetId: uuid("target_id"),
    targetVersion: timestamptz("target_version"),
    state: text("state").$type<RequestState>().notNull(),
    /** content */
    before: jsonb("before").$type<Record<string, unknown>>(),
    /** content */
    after: jsonb("after").$type<Record<string, unknown>>(),
    /** content (Phase 5) */
    source: jsonb("source").$type<unknown>(),
    coverage: jsonb("coverage").$type<CoverageStamp>(),
    /** Ids only, never text. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    failure: text("failure").$type<RequestFailure>(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: timestamptz("expires_at").notNull(),
    answeredAt: timestamptz("answered_at"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
    contentEmptiedAt: timestamptz("content_emptied_at"),
    // Phase 5: change and delete proposals.
    itemId: uuid("item_id").references((): AnyPgColumn => calendarItems.id, {
      onDelete: "set null",
    }),
    /** The item's ETag read when the proposal was made. */
    itemVersion: text("item_version"),
    /** When an approved proposal may be tried next. */
    nextAttemptAt: timestamptz("next_attempt_at"),
    /** Set on the move to `executing`. */
    executingSince: timestamptz("executing_since"),
  },
  (t) => [
    index("requests_state_expires_at_idx").on(t.state, t.expiresAt),
    index("requests_bot_id_created_at_idx").on(t.botId, t.createdAt),
  ],
);

export type RequestRow = typeof requests.$inferSelect;
export type NewRequest = typeof requests.$inferInsert;
