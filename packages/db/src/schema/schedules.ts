// Timers, their coverage marks, triggers, and the batches of events they
// hand to runs (Phase 3).
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamptz,
  unique,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import { events } from "./events.js";
import { integrations } from "./integrations.js";

export const WEEKDAYS = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** `timers.schedule`: times of day in the platform time zone. */
export interface TimerSchedule {
  /** 1 to 24 distinct "HH:MM", 24-hour. */
  times: string[];
  /** null for every day, or a non-empty list. */
  days: Weekday[] | null;
}

/** `triggers.filter`. All fields are ANDed. */
export interface TriggerFilter {
  /** Phase 10: `feed` for FreshRSS. */
  chatKind: "group" | "direct" | "feed" | null;
  /** null, or 1 to 50 chat ids. */
  chatIds: string[] | null;
  excludeChatIds: string[] | null;
  /** false: leave out the owner's messages; true: only the owner's; null: both. */
  fromOwner: boolean | null;
  /** true: only messages that mention the owner; null: any. */
  mentionsOwner: true | null;
  /** null, or event kinds. */
  kinds: string[] | null;
}

export const LABEL_MAX = 60;
export const INSTRUCTION_MAX = 4000;
export const COLLECT_SECONDS_MAX = 3600;

export const timers = pgTable(
  "timers",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    schedule: jsonb("schedule").$type<TimerSchedule>().notNull(),
    instruction: text("instruction").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    pausedAt: timestamptz("paused_at"),
    failureStreak: integer("failure_streak").notNull().default(0),
    lastDueAt: timestamptz("last_due_at"),
    /** When a failed run is tried again; null when no retry waits. */
    retryAt: timestamptz("retry_at"),
    /** Retries planned since `last_due_at`. */
    retryCount: integer("retry_count").notNull().default(0),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [index("timers_bot_id_idx").on(t.botId)],
);

export const timerMarks = pgTable(
  "timer_marks",
  {
    timerId: uuid("timer_id")
      .notNull()
      .references(() => timers.id, { onDelete: "cascade" }),
    integration: text("integration")
      .notNull()
      .references(() => integrations.name),
    seq: bigint("seq", { mode: "number" }).notNull(),
    boundaryAt: timestamptz("boundary_at").notNull(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [primaryKey({ columns: [t.timerId, t.integration] })],
);

export const triggers = pgTable(
  "triggers",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    integration: text("integration")
      .notNull()
      .references(() => integrations.name),
    filter: jsonb("filter").$type<TriggerFilter>().notNull(),
    instruction: text("instruction").notNull(),
    collectSeconds: integer("collect_seconds").notNull().default(300),
    enabled: boolean("enabled").notNull().default(true),
    pausedAt: timestamptz("paused_at"),
    failureStreak: integer("failure_streak").notNull().default(0),
    scanSeq: bigint("scan_seq", { mode: "number" }).notNull(),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    index("triggers_bot_id_idx").on(t.botId),
    check(
      "triggers_collect_seconds_check",
      sql`${t.collectSeconds} between 0 and 3600`,
    ),
  ],
);

// ---------------------------------------------------------------- Phase 13

/**
 * What a watch looks at. `events`: each new event of an event source.
 * `read`: the result of any JSON read an integration declares, with a fixed
 * input (dates and times may be relative, such as "today+7d").
 */
export type WatchSource =
  | { kind: "events"; integration: string; filter: TriggerFilter }
  | {
      kind: "read";
      integration: string;
      read: string;
      input: Record<string, string | number | boolean>;
    };

export const WATCH_SENSITIVITIES = ["high", "normal", "low"] as const;
export type WatchSensitivity = (typeof WATCH_SENSITIVITIES)[number];

export const watches = pgTable(
  "watches",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    source: jsonb("source").$type<WatchSource>().notNull(),
    /** Short names for the kinds of item that wake the bot; the decision model picks one, or one of its own for the rest. */
    choices: jsonb("choices").$type<string[]>().notNull(),
    /** What people call the owner, besides their name: read as the owner's name. */
    ownerNames: jsonb("owner_names").$type<string[]>().notNull().default([]),
    sensitivity: text("sensitivity").$type<WatchSensitivity>().notNull(),
    /** What the woken run does. */
    instruction: text("instruction").notNull(),
    everyMinutes: integer("every_minutes").notNull(),
    /** null: all day. */
    hours: jsonb("hours").$type<{ from: string; to: string }>(),
    maxWakesPerDay: integer("max_wakes_per_day").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    pausedAt: timestamptz("paused_at"),
    failureStreak: integer("failure_streak").notNull().default(0),
    /** `events` only: the last event looked at. */
    scanSeq: bigint("scan_seq", { mode: "number" }).notNull().default(0),
    /** null until the first check, and again after a new start. */
    lastCheckedAt: timestamptz("last_checked_at"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    index("watches_bot_id_idx").on(t.botId),
    check(
      "watches_every_minutes_check",
      sql`${t.everyMinutes} between 1 and 1440`,
    ),
  ],
);

/** `baseline`: already there at a list's first check, so not judged. */
export const WATCH_OUTCOMES = ["yes", "unsure", "no", "baseline"] as const;
export type WatchOutcome = (typeof WATCH_OUTCOMES)[number];

/** The latest judgement of each item a watch has seen. */
export const watchItems = pgTable(
  "watch_items",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    watchId: uuid("watch_id")
      .notNull()
      .references(() => watches.id, { onDelete: "cascade" }),
    /** Names the item within its source; "" for a whole reading. */
    key: text("key").notNull(),
    /** SHA-256 of the content judged. */
    hash: text("hash").notNull(),
    /** For an event; its text stays in `events`. */
    eventSeq: bigint("event_seq", { mode: "number" }).references(
      () => events.seq,
      { onDelete: "cascade" },
    ),
    /** content: a read's item. null for an event. */
    content: jsonb("content").$type<unknown>(),
    outcome: text("outcome").$type<WatchOutcome>().notNull(),
    /** The combined probability of yes; null when it was not judged. */
    probability: real("probability"),
    /** A whole reading: it woke the bot and has not been a clear no since. */
    fired: boolean("fired").notNull().default(false),
    /** Waits to be handed to a run. */
    pending: boolean("pending").notNull().default(false),
    /** The run it was handed to (no reference: runs.ts imports this file). */
    runId: uuid("run_id"),
    judgedAt: timestamptz("judged_at").notNull(),
  },
  (t) => [
    unique("watch_items_watch_id_key_key").on(t.watchId, t.key),
    index("watch_items_pending_idx")
      .on(t.watchId)
      .where(sql`${t.pending}`),
    index("watch_items_run_id_idx").on(t.runId),
    index("watch_items_event_seq_idx").on(t.eventSeq),
    index("watch_items_judged_at_idx").on(t.judgedAt),
  ],
);

export const BATCH_STATUSES = ["collecting", "queued", "started"] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];

export const batches = pgTable(
  "batches",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    triggerId: uuid("trigger_id").references(() => triggers.id, {
      onDelete: "cascade",
    }),
    timerId: uuid("timer_id").references(() => timers.id, {
      onDelete: "cascade",
    }),
    integration: text("integration").notNull(),
    status: text("status").$type<BatchStatus>().notNull(),
    openedAt: timestamptz("opened_at").notNull(),
    closesAt: timestamptz("closes_at"),
    leftOut: integer("left_out").notNull().default(0),
    windowFrom: timestamptz("window_from"),
    windowTo: timestamptz("window_to"),
  },
  (t) => [
    check(
      "batches_one_owner_check",
      sql`(${t.triggerId} is null) <> (${t.timerId} is null)`,
    ),
    index("batches_trigger_id_status_idx").on(t.triggerId, t.status),
    index("batches_timer_id_idx").on(t.timerId),
  ],
);

export const batchEvents = pgTable(
  "batch_events",
  {
    batchId: uuid("batch_id")
      .notNull()
      .references(() => batches.id, { onDelete: "cascade" }),
    eventSeq: bigint("event_seq", { mode: "number" })
      .notNull()
      .references(() => events.seq, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.batchId, t.eventSeq] }),
    index("batch_events_event_seq_idx").on(t.eventSeq),
  ],
);

export type TimerRow = typeof timers.$inferSelect;
export type NewTimer = typeof timers.$inferInsert;
export type TimerMarkRow = typeof timerMarks.$inferSelect;
export type NewTimerMark = typeof timerMarks.$inferInsert;
export type TriggerRow = typeof triggers.$inferSelect;
export type NewTrigger = typeof triggers.$inferInsert;
export type WatchRow = typeof watches.$inferSelect;
export type NewWatch = typeof watches.$inferInsert;
export type WatchItemRow = typeof watchItems.$inferSelect;
export type NewWatchItem = typeof watchItems.$inferInsert;
export type BatchRow = typeof batches.$inferSelect;
export type NewBatch = typeof batches.$inferInsert;
export type BatchEventRow = typeof batchEvents.$inferSelect;
