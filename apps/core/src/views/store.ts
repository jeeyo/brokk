// Stored views: writing one after its check, reading them for the routes,
// and deleting one (routes `GET/DELETE /api/views/{id}`, `GET
// /api/bots/{id}/views`).

import type { StoredView, ViewSummary } from "@brokk/views";
import { VIEW_CATALOG_ID, VIEW_FORMAT } from "@brokk/views";
import { now } from "../clock.js";
import { deleteView } from "../outputs/delete.js";
import { beforeTime, clampLimit } from "../requests/store.js";
import { iso, isoOrNull, isUuid, json, type Q } from "../runs/sql.js";
import { ServiceError, type Page, type ViewService } from "../services.js";

interface ViewRow {
  id: string;
  bot_id: string;
  run_id: string | null;
  conversation_id: string | null;
  title: string;
  format: string;
  catalog_id: string;
  messages: unknown[];
  components: number;
  created_at: string;
}

export function storedView(r: ViewRow): StoredView {
  return {
    id: r.id,
    botId: r.bot_id,
    runId: r.run_id,
    conversationId: r.conversation_id,
    title: r.title,
    format: r.format,
    catalogId: r.catalog_id,
    messages: r.messages,
    createdAt: isoOrNull(r.created_at) as string,
  };
}

function summary(r: Omit<ViewRow, "messages">): ViewSummary {
  return {
    id: r.id,
    botId: r.bot_id,
    runId: r.run_id,
    conversationId: r.conversation_id,
    title: r.title,
    components: r.components,
    createdAt: isoOrNull(r.created_at) as string,
  };
}

export async function insertView(
  q: Q,
  v: {
    botId: string;
    runId: string | null;
    conversationId: string | null;
    title: string;
    source: string;
    messages: unknown[];
    components: number;
  },
): Promise<string> {
  const rows = await q<{ id: string }[]>`
    insert into views (bot_id, run_id, conversation_id, title, format, catalog_id, source, messages, components, created_at)
    values (${v.botId}, ${v.runId}, ${v.conversationId}, ${v.title}, ${VIEW_FORMAT}, ${VIEW_CATALOG_ID},
      ${v.source}, ${json(v.messages)}::jsonb, ${v.components}, ${iso(now())}::timestamptz)
    returning id`;
  return (rows[0] as { id: string }).id;
}

export async function getView(q: Q, id: string): Promise<StoredView> {
  if (!isUuid(id)) throw new ServiceError("not_found");
  const rows = await q<ViewRow[]>`select * from views where id = ${id}`;
  if (!rows[0]) throw new ServiceError("not_found");
  return storedView(rows[0]);
}

/** Stored views by id, for a conversation page. */
export async function viewsByIds(
  q: Q,
  ids: readonly string[],
): Promise<Record<string, StoredView>> {
  const out: Record<string, StoredView> = {};
  if (ids.length === 0) return out;
  const rows = await q<
    ViewRow[]
  >`select * from views where id = any(${[...ids]}::uuid[])`;
  for (const r of rows) out[r.id] = storedView(r);
  return out;
}

/** A run's views, oldest first, for the run page. */
export async function runViews(
  q: Q,
  runId: string,
): Promise<{ id: string; title: string; createdAt: string }[]> {
  const rows = await q<{ id: string; title: string; created_at: string }[]>`
    select id, title, created_at from views where run_id = ${runId} order by created_at, id`;
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    createdAt: isoOrNull(r.created_at) as string,
  }));
}

export async function listBotViews(
  q: Q,
  botId: string,
  page: Page,
): Promise<ViewSummary[]> {
  if (!isUuid(botId)) throw new ServiceError("bad_input", "botId");
  const before = await beforeTime(q, "views", page.before);
  const rows = await q<Omit<ViewRow, "messages">[]>`
    select id, bot_id, run_id, conversation_id, title, format, catalog_id, components, created_at
    from views where bot_id = ${botId}
      and (${before}::timestamptz is null or created_at < ${before}::timestamptz)
    order by created_at desc, id desc limit ${clampLimit(page.limit)}`;
  return rows.map(summary);
}

/** Deletes one view (outputs/delete.ts); its turn stays, with `view_id` null. */
export async function removeView(q: Q, id: string): Promise<void> {
  if (!isUuid(id)) throw new ServiceError("not_found");
  await deleteView(q, id);
}

export function createViewService(d: { sql: Q }): ViewService {
  return {
    get: (id) => getView(d.sql, id),
    listForBot: (botId, page) => listBotViews(d.sql, botId, page),
    remove: (id) => removeView(d.sql, id),
  };
}
