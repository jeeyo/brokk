// Sandboxes (Phase 7): one row per bot that holds a sandbox tool grant. All
// of a sandbox's state is here; nothing about it lives only in memory except
// its VNC password. No column holds text from a chat, a page or a command.
//
// Migration 0008 also creates the view `home_proxy_access` (custom SQL in
// the migration, not a Drizzle table), the only thing `brokk_home_proxy`
// may read.
import { sql } from "drizzle-orm";
import {
  boolean,
  bytea,
  index,
  integer,
  pgTable,
  text,
  timestamptz,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";

export const SANDBOX_STATUSES = [
  "stopped",
  "starting",
  "ready",
  "stopping",
  "failed",
] as const;
export type SandboxStatus = (typeof SANDBOX_STATUSES)[number];

export const SANDBOX_STOP_REASONS = [
  "idle",
  "owner",
  "bot_deleted",
  "slot",
  "expired",
  "restart",
  "failed",
] as const;
export type SandboxStopReason = (typeof SANDBOX_STOP_REASONS)[number];

export const SANDBOX_FAILURES = [
  "start_timeout",
  "create_failed",
  "not_ready",
] as const;
export type SandboxFailure = (typeof SANDBOX_FAILURES)[number];

export const CLAIM_STATES = ["none", "present", "deleting"] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

/** Tool grants that need a sandbox. */
export const TOOL_GRANTS = ["browser", "shell"] as const;
export type ToolGrant = (typeof TOOL_GRANTS)[number];

/** The name of the view the internal proxy reads. */
export const HOME_PROXY_VIEW = "home_proxy_access";

export const sandboxes = pgTable(
  "sandboxes",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** Null after the bot is deleted, until its claim is gone. */
    botId: uuid("bot_id")
      .unique("sandboxes_bot_id_key")
      .references(() => bots.id, { onDelete: "set null" }),
    /** `bot-<bot id>`. */
    claimName: text("claim_name").notNull().unique("sandboxes_claim_name_key"),
    claimState: text("claim_state").$type<ClaimState>().notNull(),
    status: text("status").$type<SandboxStatus>().notNull(),
    /** The sandbox system's id while one exists. */
    backendId: text("backend_id"),
    /** SHA-256 of the internal proxy token; set at start, cleared at stop. */
    tokenHash: bytea("token_hash").unique("sandboxes_token_hash_key"),
    viewSince: timestamptz("view_since"),
    viewSeenAt: timestamptz("view_seen_at"),
    waitingForSlot: boolean("waiting_for_slot").notNull().default(false),
    startedAt: timestamptz("started_at"),
    readyAt: timestamptz("ready_at"),
    stoppedAt: timestamptz("stopped_at"),
    lastUsedAt: timestamptz("last_used_at"),
    stopReason: text("stop_reason").$type<SandboxStopReason>(),
    failure: text("failure").$type<SandboxFailure>(),
    starts: integer("starts").notNull().default(0),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [index("sandboxes_status_idx").on(t.status)],
);

export type SandboxRow = typeof sandboxes.$inferSelect;
export type NewSandbox = typeof sandboxes.$inferInsert;
