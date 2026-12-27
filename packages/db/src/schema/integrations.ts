// Integration setup and per-bot grants.
import { sql } from "drizzle-orm";
import {
  boolean,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamptz,
  uuid,
} from "./columns.js";
import { bots } from "./bots.js";
import { users } from "./users.js";

export const integrations = pgTable("integrations", {
  name: text("name").primaryKey(),
  capabilities: text("capabilities").array().notNull(),
  state: jsonb("state").$type<Record<string, unknown>>().notNull().default({}),
  setUpAt: timestamptz("set_up_at"),
  /**
   * The integration runs in the bot's sandbox (a skill): a bot may hold it
   * only while it holds the shell.
   */
  requiresSandbox: boolean("requires_sandbox").notNull().default(false),
});

export const botIntegrationGrants = pgTable(
  "bot_integration_grants",
  {
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    integration: text("integration")
      .notNull()
      .references(() => integrations.name),
    capabilities: text("capabilities").array().notNull(),
  },
  (t) => [primaryKey({ columns: [t.botId, t.integration] })],
);

/**
 * The LINE chats each bot may propose messages to. The owner picks them on
 * the bot's page; no row, no sending.
 */
export const botLineSendChats = pgTable(
  "bot_line_send_chats",
  {
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    chatId: text("chat_id").notNull(),
    /** May be sent without end-to-end encryption, if the chat takes no other. */
    allowPlain: boolean("allow_plain").notNull().default(false),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [primaryKey({ columns: [t.botId, t.chatId] })],
);

/**
 * LINE messages brokk sent. They sync back as the owner's own messages;
 * this tells the two apart. Ids only.
 */
export const lineSentMessages = pgTable(
  "line_sent_messages",
  {
    /** Whose LINE account sent it. */
    account: uuid("account")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** LINE's message id: `events.external_id` of the synced copy. */
    externalId: text("external_id").notNull(),
    botId: uuid("bot_id").references(() => bots.id, { onDelete: "set null" }),
    sentAt: timestamptz("sent_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [primaryKey({ columns: [t.account, t.externalId] })],
);

export type IntegrationRow = typeof integrations.$inferSelect;
export type NewIntegration = typeof integrations.$inferInsert;
export type BotIntegrationGrantRow = typeof botIntegrationGrants.$inferSelect;
