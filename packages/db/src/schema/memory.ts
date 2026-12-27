// Memory pages (Phase 4): a bot's private pages and the shared pages, in one
// table with a `scope` column. Pages are kept until the owner deletes them,
// so no column here is emptied by the retention job.
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamptz,
  uniqueIndex,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import { users } from "./users.js";
import { requests } from "./requests.js";
import type { RunOrigin } from "./runs.js";
import { runs } from "./runs.js";

export const MEMORY_SCOPES = ["private", "shared"] as const;
export type MemoryScopeValue = (typeof MEMORY_SCOPES)[number];

export const MEMORY_WRITERS = ["run", "owner"] as const;
export type MemoryWrittenBy = (typeof MEMORY_WRITERS)[number];

/** Longest title, in characters. */
export const MEMORY_TITLE_MAX = 120;
/** Most links on one page. */
export const MEMORY_LINKS_MAX = 20;
/** Most source messages kept on one page. */
export const MEMORY_SOURCES_MAX = 50;

export const memoryPages = pgTable(
  "memory_pages",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    scope: text("scope").$type<MemoryScopeValue>().notNull(),
    /** The bot a private page belongs to. Null for a shared page. */
    botId: uuid("bot_id").references(() => bots.id, { onDelete: "cascade" }),
    /** Phase 11: whose page (a shared page is shared among one user's bots). */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Shared pages: the one bot allowed to change it. */
    writerBotId: uuid("writer_bot_id").references(() => bots.id, {
      onDelete: "set null",
    }),
    writerName: text("writer_name"),
    title: text("title").notNull(),
    body: text("body").notNull(),
    links: uuid("links")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    /** No reference: events are deleted after a year and the page stays. */
    sourceEventSeqs: bigint("source_event_seqs", { mode: "number" })
      .array()
      .notNull()
      .default(sql`'{}'::bigint[]`),
    sourceRunId: uuid("source_run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    sourceRequestId: uuid("source_request_id").references(
      (): AnyPgColumn => requests.id,
      { onDelete: "set null" },
    ),
    writtenBy: text("written_by").$type<MemoryWrittenBy>().notNull(),
    runOrigin: text("run_origin").$type<RunOrigin>(),
    runReadChat: boolean("run_read_chat").notNull().default(false),
    searchText: text("search_text")
      .notNull()
      .generatedAlwaysAs(sql`title || ' ' || body`),
    version: integer("version").notNull().default(1),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    check(
      "memory_pages_scope_check",
      sql`(scope = 'private' and bot_id is not null and writer_bot_id is null) or (scope = 'shared' and bot_id is null)`,
    ),
    check("memory_pages_written_by_check", sql`written_by in ('run', 'owner')`),
    uniqueIndex("memory_pages_private_title_key")
      .on(t.botId, sql`lower(title)`)
      .where(sql`scope = 'private'`),
    uniqueIndex("memory_pages_shared_title_key")
      .on(t.userId, sql`lower(title)`)
      .where(sql`scope = 'shared'`),
    index("memory_pages_bot_id_updated_at_idx").on(t.botId, t.updatedAt),
    index("memory_pages_scope_updated_at_idx").on(t.scope, t.updatedAt),
    index("memory_pages_search_trgm_idx").using(
      "gin",
      t.searchText.op("gin_trgm_ops"),
    ),
  ],
);

export type MemoryPageRow = typeof memoryPages.$inferSelect;
export type NewMemoryPage = typeof memoryPages.$inferInsert;
