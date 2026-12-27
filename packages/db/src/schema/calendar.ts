// Calendar items brokk created (Phase 5). One row per item; it holds no
// title, time or text: those stay on the calendar server.
import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { pgTable, text, timestamptz, uuid } from "./columns.js";
import { bots } from "./bots.js";
import { requests } from "./requests.js";

export const CALENDAR_ITEM_KINDS = ["event", "task"] as const;
export type CalendarItemKind = (typeof CALENDAR_ITEM_KINDS)[number];

export const CALENDAR_ITEM_STATES = ["present", "deleted"] as const;
export type CalendarItemState = (typeof CALENDAR_ITEM_STATES)[number];

export const calendarItems = pgTable("calendar_items", {
  /** The id of the proposal that created it. */
  id: uuid("id").primaryKey(),
  kind: text("kind").$type<CalendarItemKind>().notNull(),
  /** For example `owner/brokk-events`. */
  collection: text("collection").notNull(),
  /** The item's path. */
  itemRef: text("item_ref").notNull().unique(),
  /** `brokk-<id>`. */
  uid: text("uid").notNull().unique(),
  createdRequestId: uuid("created_request_id")
    .unique()
    .references((): AnyPgColumn => requests.id, { onDelete: "set null" }),
  createdByBotId: uuid("created_by_bot_id").references(() => bots.id, {
    onDelete: "set null",
  }),
  /** The ETag after brokk's last write. */
  version: text("version"),
  state: text("state").$type<CalendarItemState>().notNull(),
  createdAt: timestamptz("created_at")
    .notNull()
    .default(sql`now()`),
  updatedAt: timestamptz("updated_at")
    .notNull()
    .default(sql`now()`),
  deletedAt: timestamptz("deleted_at"),
});

export type CalendarItemRow = typeof calendarItems.$inferSelect;
export type NewCalendarItem = typeof calendarItems.$inferInsert;
