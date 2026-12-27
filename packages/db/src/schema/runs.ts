// Runs, the tool calls they made, what they read, and the owner's "wrong"
// marks (Phase 3). Columns marked "content" may quote chat text or what a
// model wrote; the Phase 8 retention job empties them after one year.
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  bigint,
  bytea,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamptz,
  unique,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import { conversations, conversationTurns } from "./conversations.js";
import { requests } from "./requests.js";
import { batches, timers, triggers, watches } from "./schedules.js";

export const RUN_ORIGINS = [
  "owner",
  "timer",
  "trigger",
  "handed_task",
  "watch", // Phase 13
] as const;
export type RunOrigin = (typeof RUN_ORIGINS)[number];

export const RUN_STATUSES = [
  "queued",
  "waiting_sandbox",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Final statuses: a run in one of these never changes again. */
export const RUN_FINAL_STATUSES = [
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
] as const satisfies readonly RunStatus[];

export const RUN_FAILURES = [
  "deadline",
  "harness_unavailable",
  "workspace_refused",
  "too_large",
  "session_failed",
  "checkpoint_failed",
  "interrupted_by_restart",
  "cancelled",
  // Phase 7: the run waited too often or too long for its sandbox.
  "sandbox_unavailable",
  // Phase 11 step 3: refused, the bot's user had used today's runs.
  "daily_limit",
] as const;
export type RunFailure = (typeof RUN_FAILURES)[number];

/** Failures that add to a timer's or trigger's failure streak. */
export const RUN_FAILURES_COUNTING = [
  "deadline",
  "harness_unavailable",
  "workspace_refused",
  "too_large",
  "session_failed",
  "sandbox_unavailable",
] as const satisfies readonly RunFailure[];

/** Queue priority by origin: lower runs first. */
export const RUN_PRIORITY = {
  owner: 0,
  trigger: 1,
  handed_task: 1,
  watch: 1,
  timer: 2,
} as const satisfies Record<RunOrigin, number>;

export const runs = pgTable(
  "runs",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    origin: text("origin").$type<RunOrigin>().notNull(),
    timerId: uuid("timer_id").references(() => timers.id, {
      onDelete: "set null",
    }),
    triggerId: uuid("trigger_id").references(() => triggers.id, {
      onDelete: "set null",
    }),
    /** Phase 13 */
    watchId: uuid("watch_id").references(() => watches.id, {
      onDelete: "set null",
    }),
    conversationId: uuid("conversation_id").references(
      (): AnyPgColumn => conversations.id,
      { onDelete: "set null" },
    ),
    turnId: uuid("turn_id").references(
      (): AnyPgColumn => conversationTurns.id,
      { onDelete: "set null" },
    ),
    handoffRequestId: uuid("handoff_request_id").references(
      (): AnyPgColumn => requests.id,
      { onDelete: "set null" },
    ),
    batchId: uuid("batch_id").references(() => batches.id, {
      onDelete: "set null",
    }),
    status: text("status").$type<RunStatus>().notNull(),
    failure: text("failure").$type<RunFailure>(),
    priority: smallint("priority").notNull(),
    queuedAt: timestamptz("queued_at")
      .notNull()
      .default(sql`now()`),
    startedAt: timestamptz("started_at"),
    endedAt: timestamptz("ended_at"),
    startBy: timestamptz("start_by"),
    deadlineAt: timestamptz("deadline_at"),
    /** SHA-256 of the run token. Set at start, cleared at the end. */
    tokenHash: bytea("token_hash").unique("runs_token_hash_key"),
    sessionId: text("session_id"),
    traceId: text("trace_id"),
    /** content */
    instruction: text("instruction"),
    /** content */
    prompt: text("prompt"),
    /** content */
    output: text("output"),
    messageCount: integer("message_count").notNull().default(0),
    tokensIn: integer("tokens_in"),
    tokensOut: integer("tokens_out"),
    tokensReasoning: integer("tokens_reasoning"),
    sessionMs: integer("session_ms"),
    toolMs: integer("tool_ms"),
    modelMs: integer("model_ms"),
    toolCalls: integer("tool_calls").notNull().default(0),
    contentEmptiedAt: timestamptz("content_emptied_at"),
    // Phase 7: runs that wait for a sandbox.
    /** First move to `waiting_sandbox`. */
    waitingSince: timestamptz("waiting_since"),
    sandboxWaits: integer("sandbox_waits").notNull().default(0),
    /** W3C `traceparent` of the first attempt's `run` span. */
    traceParent: text("trace_parent"),
  },
  (t) => [
    index("runs_status_priority_queued_at_idx").on(
      t.status,
      t.priority,
      t.queuedAt,
    ),
    index("runs_bot_id_queued_at_idx").on(t.botId, t.queuedAt),
    index("runs_conversation_id_idx").on(t.conversationId),
    index("runs_timer_id_idx").on(t.timerId),
    index("runs_trigger_id_idx").on(t.triggerId),
    index("runs_watch_id_idx").on(t.watchId),
  ],
);

export const TOOL_OUTCOMES = ["ok", "refused", "error"] as const;
export type ToolOutcome = (typeof TOOL_OUTCOMES)[number];

/** Codes a tool returns as its error text. No error carries free text. */
export const TOOL_ERROR_CODES = [
  "origin_refused",
  "not_granted",
  "token_mismatch",
  "bad_input",
  "not_found",
  "message_limit",
  "tool_limit",
  "direct_only",
  "unknown_source",
  "no_source",
  "integration_unavailable",
  "internal",
  // Phase 4 (memory)
  "page_limit",
  "not_writer",
  "title_taken",
  // Phase 5 (calendar proposals)
  "attendees_refused",
  "not_brokk_item",
  "no_change",
  "unknown_collection",
  "date_out_of_range",
  // Phase 6 (views and images)
  "view_invalid",
  "not_image",
  "image_too_large",
  "image_limit",
  // Phase 7 (sandboxes)
  "sandbox_not_ready",
  "sandbox_error",
  "navigation_failed",
  "bad_url",
  "timeout",
  "search_unavailable",
  "search_limit",
  // Phase 13: no decision model is set up.
  "watches_off",
] as const;
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export const runToolCalls = pgTable(
  "run_tool_calls",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    /** brokk's tool name, for example `feed_post` (no `brokk_` prefix). */
    tool: text("tool").notNull(),
    startedAt: timestamptz("started_at").notNull(),
    durationMs: integer("duration_ms").notNull(),
    outcome: text("outcome").$type<ToolOutcome>().notNull(),
    errorCode: text("error_code").$type<ToolErrorCode>(),
    /** content */
    arguments: jsonb("arguments").$type<unknown>(),
    /** content */
    result: jsonb("result").$type<unknown>(),
  },
  (t) => [index("run_tool_calls_run_id_idx").on(t.runId)],
);

export const RUN_READ_SOURCES = ["batch", "read"] as const;
export type RunReadSource = (typeof RUN_READ_SOURCES)[number];

export const runReads = pgTable(
  "run_reads",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    integration: text("integration").notNull(),
    source: text("source").$type<RunReadSource>().notNull(),
    /** For `read`: the query name. */
    readName: text("read_name"),
    windowFrom: timestamptz("window_from").notNull(),
    windowTo: timestamptz("window_to").notNull(),
    eventSeqs: bigint("event_seqs", { mode: "number" })
      .array()
      .notNull()
      .default(sql`'{}'::bigint[]`),
    chatIds: text("chat_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    lateSeqs: bigint("late_seqs", { mode: "number" })
      .array()
      .notNull()
      .default(sql`'{}'::bigint[]`),
    leftOut: integer("left_out").notNull().default(0),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [index("run_reads_run_id_idx").on(t.runId)],
);

export const WRONG_TARGET_KINDS = [
  "feed_post",
  "alert",
  "request",
  "run",
] as const;
export type WrongTargetKind = (typeof WRONG_TARGET_KINDS)[number];
export const WRONG_NOTE_MAX = 1000;

export const wrongMarks = pgTable(
  "wrong_marks",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    targetKind: text("target_kind").$type<WrongTargetKind>().notNull(),
    targetId: uuid("target_id").notNull(),
    note: text("note"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    unique("wrong_marks_target_kind_target_id_key").on(
      t.targetKind,
      t.targetId,
    ),
    index("wrong_marks_run_id_idx").on(t.runId),
  ],
);

export type RunRow = typeof runs.$inferSelect;
export type NewRun = typeof runs.$inferInsert;
export type RunToolCallRow = typeof runToolCalls.$inferSelect;
export type NewRunToolCall = typeof runToolCalls.$inferInsert;
export type RunReadRow = typeof runReads.$inferSelect;
export type NewRunRead = typeof runReads.$inferInsert;
export type WrongMarkRow = typeof wrongMarks.$inferSelect;
export type NewWrongMark = typeof wrongMarks.$inferInsert;
