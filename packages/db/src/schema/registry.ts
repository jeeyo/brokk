// Phase 11 step 5: the registry of published bots. Any user may publish one
// of their bots; every user may install a copy. A version is never changed
// once published; publishing again makes the next number. What a version
// holds is the bot's instructions, timers, triggers and watches (without the
// publisher's chats or name) and what it needs: never its conversation, memory,
// files, settings or anything from the publisher's integrations.
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamptz,
  unique,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import type { WatchSensitivity } from "./schedules.js";
import { users } from "./users.js";

export const REGISTRY_STATUSES = ["listed", "unpublished", "removed"] as const;
export type RegistryStatus = (typeof REGISTRY_STATUSES)[number];

/** What a published version asks the installer to grant. */
export interface RegistryNeeds {
  /** Integration (or skill) name to the capabilities it asks for, sorted. */
  integrations: Record<string, string[]>;
  /** Tool grants: `browser`, `shell`. A skill implies `shell`. */
  tools: string[];
}

export interface RegistryTimer {
  label: string;
  schedule: { times: string[]; days: string[] | null };
  instruction: string;
  enabled: boolean;
}

/**
 * A published trigger. Its filter never names the publisher's chats:
 * `chatIds` and `excludeChatIds` are null, and `needsChats` says the
 * publisher's trigger listed chats, which the installer fills in ("which
 * feeds?"). Left empty, the installed trigger starts off.
 */
export interface RegistryTrigger {
  label: string;
  integration: string;
  filter: {
    chatKind: "group" | "direct" | "feed" | null;
    chatIds: null;
    excludeChatIds: null;
    fromOwner: boolean | null;
    mentionsOwner: true | null;
    kinds: string[] | null;
  };
  needsChats: boolean;
  instruction: string;
  collectSeconds: number;
  enabled: boolean;
}

/**
 * A published watch. As with a trigger, it never names the publisher's
 * chats. `{owner}` in the label and choices stands for the name of whoever
 * installs it.
 */
export interface RegistryWatch {
  label: string;
  source:
    | {
        kind: "events";
        integration: string;
        filter: RegistryTrigger["filter"];
      }
    | {
        kind: "read";
        integration: string;
        read: string;
        input: Record<string, string | number | boolean>;
      };
  needsChats: boolean;
  choices: string[];
  sensitivity: WatchSensitivity;
  instruction: string;
  everyMinutes: number;
  hours: { from: string; to: string } | null;
  maxWakesPerDay: number;
  enabled: boolean;
}

/** The parts of a bot a version holds, and the content an installed bot remembers. */
export interface RegistryContent {
  instructions: string;
  needs: RegistryNeeds;
  timers: RegistryTimer[];
  triggers: RegistryTrigger[];
  /** Missing from versions published before watches were shared. */
  watches?: RegistryWatch[];
}

export const registryBots = pgTable(
  "registry_bots",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** Unique, from the name: lower case letters, digits and `-`. */
    slug: text("slug").notNull().unique("registry_bots_slug_key"),
    name: text("name").notNull(),
    description: text("description").notNull(),
    /** Null once the publisher's account is deleted: the listing stays. */
    publisherId: uuid("publisher_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /** The publisher's bot it is published from; "Publish an update" uses it. */
    sourceBotId: uuid("source_bot_id")
      .unique("registry_bots_source_bot_id_key")
      .references(() => bots.id, { onDelete: "set null" }),
    status: text("status").$type<RegistryStatus>().notNull().default("listed"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    check(
      "registry_bots_status_check",
      sql`${t.status} in ('listed', 'unpublished', 'removed')`,
    ),
  ],
);

export const registryVersions = pgTable(
  "registry_versions",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    registryBotId: uuid("registry_bot_id")
      .notNull()
      .references(() => registryBots.id, { onDelete: "cascade" }),
    /** 1, 2, 3… per registry bot. */
    number: integer("number").notNull(),
    /** "What changed", up to 500 characters. */
    notes: text("notes").notNull(),
    content: jsonb("content").$type<RegistryContent>().notNull(),
    deprecated: boolean("deprecated").notNull().default(false),
    /** Set when the admin removes the version: gone from the list. */
    removedAt: timestamptz("removed_at"),
    publishedAt: timestamptz("published_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    unique("registry_versions_bot_number_key").on(t.registryBotId, t.number),
    check("registry_versions_number_check", sql`${t.number} >= 1`),
    index("registry_versions_bot_idx").on(t.registryBotId),
  ],
);

export type RegistryBotRow = typeof registryBots.$inferSelect;
export type NewRegistryBot = typeof registryBots.$inferInsert;
export type RegistryVersionRow = typeof registryVersions.$inferSelect;
export type NewRegistryVersion = typeof registryVersions.$inferInsert;
