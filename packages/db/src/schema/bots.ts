// Bots, their settings, tool grants and internal access lists, and the
// platform's own small state (Phase 3).
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  boolean,
  integer,
  jsonb,
  pgTable,
  text,
  timestamptz,
  unique,
  uuid,
} from "./columns.js";
import { registryBots, type RegistryContent } from "./registry.js";
import { users } from "./users.js";

export const bots = pgTable(
  "bots",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** Phase 11: whose bot it is; everything under it is theirs. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Unique per user (Phase 11). */
    name: text("name").notNull(),
    instructions: text("instructions").notNull(),
    /** SHA-256 of the shipped default file, 64 hex characters (Phase 3). */
    instructionsDefaultVersion: text("instructions_default_version"),
    instructionsEdited: boolean("instructions_edited").notNull().default(false),
    /** A newer shipped default, kept when the owner has edited the instructions (Phase 3). */
    offeredInstructions: text("offered_instructions"),
    /** Its SHA-256 (Phase 3). */
    offeredInstructionsVersion: text("offered_instructions_version"),
    settings: jsonb("settings")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    toolGrants: text("tool_grants")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    homeAccess: text("home_access")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** The owner muted it: its messages and alerts send no push. */
    muted: boolean("muted").notNull().default(false),
    /** Phase 11 step 5: the registry bot it was installed from, if any. */
    registryBotId: uuid("registry_bot_id").references(
      (): AnyPgColumn => registryBots.id,
      {
        onDelete: "set null",
      },
    ),
    /** The version it is on. */
    registryVersion: integer("registry_version"),
    /**
     * The content it was installed (or last updated) with, so the update
     * screen can say which of the user's own changes an update replaces.
     */
    registryContent: jsonb("registry_content").$type<RegistryContent>(),
    /** The newest version whose offer the user dismissed. */
    registryDismissed: integer("registry_dismissed"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [unique("bots_user_id_name_key").on(t.userId, t.name)],
);

/**
 * Keys of `platform_state`: the seeds' marks, and Phase 8's last day the
 * retention job finished (a `YYYY-MM-DD` string in the platform time zone).
 */
export const PLATFORM_STATE_KEYS = [
  "digester_seeded_at", // the ready-made bot before `butler`
  "butler_seeded_at",
  "retention_last_day",
] as const;
export type PlatformStateKey = (typeof PLATFORM_STATE_KEYS)[number];

export const platformState = pgTable("platform_state", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<unknown>().notNull(),
  updatedAt: timestamptz("updated_at")
    .notNull()
    .default(sql`now()`),
});

export type BotRow = typeof bots.$inferSelect;
export type NewBot = typeof bots.$inferInsert;
export type PlatformStateRow = typeof platformState.$inferSelect;
export type NewPlatformState = typeof platformState.$inferInsert;
