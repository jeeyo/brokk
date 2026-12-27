// Files the owner attaches in a bot's chat (sandbox notes, "Attaching
// files"). A file waits here until brokk-core copies it into the bot's
// sandbox (files/uploads/<name>), then its bytes are dropped and only the
// name and size stay. Never logged.
import { sql } from "drizzle-orm";
import {
  bytea,
  index,
  integer,
  pgTable,
  text,
  timestamptz,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";

export const BOT_FILE_STATUSES = ["pending", "delivered"] as const;
export type BotFileStatus = (typeof BOT_FILE_STATUSES)[number];

/** The largest file the owner may attach. */
export const BOT_FILE_MAX_BYTES = 25 * 1024 * 1024;

export const botFiles = pgTable(
  "bot_files",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    /** One path segment, as it will be in files/uploads/. */
    name: text("name").notNull(),
    size: integer("size").notNull(),
    /** Null once delivered. */
    content: bytea("content"),
    status: text("status").$type<BotFileStatus>().notNull().default("pending"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
    deliveredAt: timestamptz("delivered_at"),
  },
  (t) => [index("bot_files_pending_idx").on(t.botId, t.status)],
);
