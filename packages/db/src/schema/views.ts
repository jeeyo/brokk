// Views (Phase 6): what a run showed the owner with `view_render`, as the
// checked A2UI messages. Kept until the owner deletes them; deleting a
// conversation deletes its views.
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
import { conversations } from "./conversations.js";
import { runs } from "./runs.js";

export const VIEW_TITLE_MAX = 120;

export const views = pgTable(
  "views",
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
    /** Owner runs only. */
    conversationId: uuid("conversation_id").references(
      (): AnyPgColumn => conversations.id,
      { onDelete: "cascade" },
    ),
    title: text("title").notNull(),
    /** `a2ui-v0.9-express`. */
    format: text("format").notNull(),
    catalogId: text("catalog_id").notNull(),
    /** What the model wrote. */
    source: text("source").notNull(),
    /** The checked A2UI messages. */
    messages: jsonb("messages").$type<unknown[]>().notNull(),
    components: integer("components").notNull(),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    index("views_bot_id_created_at_idx").on(t.botId, t.createdAt),
    index("views_run_id_idx").on(t.runId),
    index("views_conversation_id_idx").on(t.conversationId),
  ],
);

export type ViewRow = typeof views.$inferSelect;
export type NewView = typeof views.$inferInsert;
