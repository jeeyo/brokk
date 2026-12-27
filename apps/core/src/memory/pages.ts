// Memory pages and who may read and write them (Phase 4 addendum, "Pages
// and access"). A bot reads its own private pages and every shared page; a
// private page of another bot is answered as not found, so a bot cannot
// learn that it exists. Runs write private pages only; shared pages are
// written by a confirmed request (requests/confirm.ts) or by the owner.
//
// No title, body or link title is logged; only ids, scopes and counts.

import {
  MEMORY_LINKS_MAX,
  MEMORY_SOURCES_MAX,
  MEMORY_TITLE_MAX,
} from "@brokk/db";
import { getLogger, getTracer, withSpan } from "@brokk/telemetry";
import { now } from "../clock.js";
import { memoryInstruments } from "../observe/memory-instruments.js";
import { iso, isUuid, num, type Q } from "../runs/sql.js";
import type { RunOrigin } from "../services.js";
import { seenSeqs } from "../tools/integration-read.js";
import { ToolError } from "../tools/types.js";

export { MEMORY_LINKS_MAX, MEMORY_SOURCES_MAX, MEMORY_TITLE_MAX };

const log = getLogger("memory");
const tracer = getTracer("memory");

/** A row of `memory_pages` as a raw query returns it (times as text). */
export interface PageRow {
  id: string;
  scope: "private" | "shared";
  bot_id: string | null;
  /** Phase 11: the user whose page it is (shared pages are per user). */
  user_id: string;
  writer_bot_id: string | null;
  writer_name: string | null;
  title: string;
  body: string;
  links: string[];
  source_event_seqs: (string | number)[];
  source_run_id: string | null;
  source_request_id: string | null;
  written_by: "run" | "owner";
  run_origin: RunOrigin | null;
  run_read_chat: boolean;
  version: number;
  created_at: string;
  updated_at: string;
}

/** Marked: written by a run that had read chat messages. */
export function isMarked(
  p: Pick<PageRow, "written_by" | "run_read_chat">,
): boolean {
  return p.written_by === "run" && p.run_read_chat;
}

/** The title rule: 1 to 120 characters, no line break. Undefined when it fails. */
export function cleanTitle(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  if (v.length < 1 || v.length > MEMORY_TITLE_MAX) return undefined;
  if (/[\r\n\u2028\u2029]/.test(v)) return undefined;
  if (v.trim() === "") return undefined;
  return v;
}

export function cleanText(v: unknown, max: number): string | undefined {
  if (typeof v !== "string" || v.length < 1 || v.length > max) return undefined;
  return v;
}

export async function pageById(
  q: Q,
  id: string,
  lock = false,
): Promise<PageRow | undefined> {
  if (!isUuid(id)) return undefined;
  const rows = lock
    ? await q<PageRow[]>`select * from memory_pages where id = ${id} for update`
    : await q<PageRow[]>`select * from memory_pages where id = ${id}`;
  return rows[0];
}

/** The user a bot belongs to (Phase 11), for shared pages. */
export async function botUserId(q: Q, botId: string): Promise<string | null> {
  const rows = await q<{ user_id: string }[]>`
    select user_id from bots where id = ${botId}`;
  return rows[0]?.user_id ?? null;
}

/** A page the bot may read: its own private page or a shared one of its user. */
export function canRead(
  botId: string,
  userId: string | null,
  p: Pick<PageRow, "scope" | "bot_id" | "user_id">,
): boolean {
  return p.scope === "shared" ? p.user_id === userId : p.bot_id === botId;
}

export async function readablePage(
  q: Q,
  botId: string,
  id: string,
): Promise<PageRow | undefined> {
  const p = await pageById(q, id);
  return p && canRead(botId, await botUserId(q, botId), p) ? p : undefined;
}

/** By title, case-insensitive: the bot's private page first, then a shared one. */
export async function readableByTitle(
  q: Q,
  botId: string,
  title: string,
): Promise<PageRow | undefined> {
  const rows = await q<PageRow[]>`
    select * from memory_pages
    where lower(title) = lower(${title})
      and ((scope = 'private' and bot_id = ${botId})
        or (scope = 'shared' and user_id = (select user_id from bots where id = ${botId})))
    order by (scope = 'private') desc
    limit 1`;
  return rows[0];
}

/** Titles of the given page ids, in the given order, keeping only pages `keep` allows. */
export async function linkTitles(
  q: Q,
  ids: readonly string[],
  keep: (p: Pick<PageRow, "scope" | "bot_id" | "user_id">) => boolean = () =>
    true,
): Promise<{ id: string; title: string }[]> {
  if (ids.length === 0) return [];
  const rows = await q<
    {
      id: string;
      title: string;
      scope: "private" | "shared";
      bot_id: string | null;
      user_id: string;
    }[]
  >`select id, title, scope, bot_id, user_id from memory_pages where id = any(${ids as string[]}::uuid[])`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => {
    const r = byId.get(id);
    return r && keep(r) ? [{ id: r.id, title: r.title }] : [];
  });
}

/**
 * Link titles to page ids. `private`: among the bot's private pages and the
 * shared pages (private first); `shared`: among shared pages only, so a
 * shared page never names a bot's private page. An unknown title answers
 * `bad_input` with field `links`.
 */
export async function resolveLinkTitles(
  q: Q,
  botId: string,
  scope: "private" | "shared",
  titles: unknown,
  /** Phase 9: titles with no page are left out (and named here) instead of refused. */
  missing?: string[],
): Promise<{ id: string; title: string }[]> {
  if (titles === undefined || titles === null) return [];
  if (
    !Array.isArray(titles) ||
    titles.length > MEMORY_LINKS_MAX ||
    titles.some((t) => typeof t !== "string" || t.length < 1)
  )
    throw new ToolError("bad_input", "links");
  const wanted = [...new Set((titles as string[]).map((t) => t.toLowerCase()))];
  if (wanted.length === 0) return [];
  const rows = await q<{ id: string; title: string; key: string }[]>`
    select distinct on (lower(title)) id, title, lower(title) as key
    from memory_pages
    where lower(title) = any(${wanted}::text[])
      and (${scope} = 'private' and scope = 'private' and bot_id = ${botId}
           or scope = 'shared' and user_id = (select user_id from bots where id = ${botId}))
    order by lower(title), (scope = 'private') desc`;
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return wanted.flatMap((k) => {
    const r = byKey.get(k);
    if (!r) {
      if (!missing) throw new ToolError("bad_input", "links");
      missing.push(k);
      return [];
    }
    return [{ id: r.id, title: r.title }];
  });
}

/** True when the run has been given or has fetched at least one chat message. */
export async function runReadChat(q: Q, runId: string): Promise<boolean> {
  const rows = await q<{ yes: boolean }[]>`
    select exists (
      select 1 from run_reads where run_id = ${runId} and cardinality(event_seqs) > 0
    ) as yes`;
  return rows[0]?.yes === true;
}

/**
 * Message ids to event seqs; every id must be a message the run was given or
 * fetched (the same check as alert_raise), else `unknown_source`.
 */
export async function sourceSeqs(
  q: Q,
  runId: string,
  ids: unknown,
): Promise<number[]> {
  if (ids === undefined || ids === null) return [];
  if (
    !Array.isArray(ids) ||
    ids.length > MEMORY_SOURCES_MAX ||
    ids.some((i) => typeof i !== "string")
  )
    throw new ToolError("bad_input", "sourceMessageIds");
  const wanted = [...new Set(ids as string[])];
  if (wanted.length === 0) return [];
  const seen = await seenSeqs(q, runId);
  const found = seen.length
    ? await q<{ seq: string; external_id: string }[]>`
        select seq, external_id from events
        where seq = any(${seen}::bigint[]) and external_id = any(${wanted}::text[])`
    : [];
  const byId = new Map(found.map((f) => [f.external_id, num(f.seq)]));
  if (wanted.some((id) => !byId.has(id))) throw new ToolError("unknown_source");
  return wanted.map((id) => byId.get(id) as number);
}

/** Old and new seqs, without repeats, the newest `MEMORY_SOURCES_MAX` kept. */
export function mergeSeqs(
  old: readonly (string | number)[],
  added: readonly number[],
): number[] {
  const all = [...new Set([...old.map(num), ...added])].sort((a, b) => a - b);
  return all.slice(-MEMORY_SOURCES_MAX);
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23505";
}

export interface PrivateWrite {
  botId: string;
  runId: string;
  origin: RunOrigin;
  title: unknown;
  text: unknown;
  pageId?: unknown;
  links?: unknown;
  sourceMessageIds?: unknown;
  pageMaxChars: number;
  pagesPerBot: number;
}

export interface WriteResult {
  pageId: string;
  created: boolean;
  version: number;
  /** Phase 9: link titles left out because no page has them (yet). */
  linksLeftOut?: string[];
}

/**
 * memory_write: finds the bot's private page by `pageId`, or else by title
 * (case-insensitive), and replaces it; otherwise creates it. Inside the
 * tool's transaction.
 */
export async function writePrivatePage(
  q: Q,
  w: PrivateWrite,
): Promise<WriteResult> {
  try {
    const out = await withSpan(
      tracer,
      "memory.write",
      { "memory.scope": "private", "run.origin": w.origin },
      async (span) => {
        const r = await write(q, w);
        span.setAttribute("memory.page_id", r.pageId);
        span.setAttribute("memory.marked", r.marked);
        return r;
      },
    );
    memoryInstruments().write("private", w.origin, "ok");
    log.info("memory.written", {
      "memory.page_id": out.pageId,
      "memory.scope": "private",
      "run.origin": w.origin,
      "memory.marked": out.marked,
    });
    return {
      pageId: out.pageId,
      created: out.created,
      version: out.version,
      ...(out.linksLeftOut?.length ? { linksLeftOut: out.linksLeftOut } : {}),
    };
  } catch (err) {
    if (err instanceof ToolError)
      memoryInstruments().write("private", w.origin, "refused");
    throw err;
  }
}

/**
 * Whether someone else changed the page after the run last read it, or after
 * the run began when it has not read it. A write replaces the whole page, and
 * several runs of one bot go on at once: without this, one would undo what
 * the other had just noted.
 */
async function changedMeanwhile(
  q: Q,
  page: PageRow,
  runId: string,
): Promise<boolean> {
  if (page.written_by === "run" && page.source_run_id === runId) return false;
  const rows = await q`
    select 1 from runs r where r.id = ${runId}
      and ${page.updated_at}::timestamptz > greatest(r.started_at, (
        select max(c.started_at) from run_tool_calls c
        where c.run_id = r.id and c.tool = 'memory_read' and c.outcome = 'ok'
          and c.result -> 'items' -> 0 ->> 'pageId' = ${page.id}))`;
  return rows.length > 0;
}

async function write(
  q: Q,
  w: PrivateWrite,
): Promise<WriteResult & { marked: boolean }> {
  const title = cleanTitle(w.title);
  if (title === undefined) throw new ToolError("bad_input", "title");
  const text = cleanText(w.text, w.pageMaxChars);
  if (text === undefined) throw new ToolError("bad_input", "text");
  if (w.pageId !== undefined && w.pageId !== null && !isUuid(w.pageId))
    throw new ToolError("bad_input", "pageId");

  let page: PageRow | undefined;
  if (typeof w.pageId === "string") {
    page = await pageById(q, w.pageId, true);
    // Another bot's private page, or a shared page: not this bot's to write.
    if (!page || page.scope !== "private" || page.bot_id !== w.botId)
      throw new ToolError("not_found");
  } else {
    const rows = await q<PageRow[]>`
      select * from memory_pages
      where scope = 'private' and bot_id = ${w.botId} and lower(title) = lower(${title})
      for update`;
    page = rows[0];
  }
  if (page && (await changedMeanwhile(q, page, w.runId)))
    throw new ToolError("page_changed");

  // Phase 9: a link to a page not written yet is left out, not refused, so
  // a run writing several linked pages need not order them.
  const leftOut: string[] = [];
  const links = await resolveLinkTitles(
    q,
    w.botId,
    "private",
    w.links,
    leftOut,
  );
  if (page && links.some((l) => l.id === page.id))
    throw new ToolError("bad_input", "links");
  const seqs = await sourceSeqs(q, w.runId, w.sourceMessageIds);
  const readChat = await runReadChat(q, w.runId);
  const at = iso(now());
  const linkIds = links.map((l) => l.id);

  try {
    if (page) {
      const rows = await q<{ id: string; version: number }[]>`
        update memory_pages set title = ${title}, body = ${text},
          links = ${linkIds}::uuid[],
          source_event_seqs = ${mergeSeqs(page.source_event_seqs, seqs)}::bigint[],
          source_run_id = ${w.runId}, written_by = 'run', run_origin = ${w.origin},
          run_read_chat = ${readChat}, version = version + 1,
          updated_at = ${at}::timestamptz
        where id = ${page.id}
        returning id, version`;
      const r = rows[0] as { id: string; version: number };
      return {
        pageId: r.id,
        created: false,
        version: r.version,
        marked: readChat,
        linksLeftOut: leftOut,
      };
    }
    const count = await q<{ n: number }[]>`
      select count(*)::int as n from memory_pages where scope = 'private' and bot_id = ${w.botId}`;
    if ((count[0]?.n ?? 0) >= w.pagesPerBot) throw new ToolError("page_limit");
    const rows = await q<{ id: string; version: number }[]>`
      insert into memory_pages (scope, bot_id, title, body, links, source_event_seqs,
        source_run_id, written_by, run_origin, run_read_chat, created_at, updated_at)
      values ('private', ${w.botId}, ${title}, ${text}, ${linkIds}::uuid[],
        ${mergeSeqs([], seqs)}::bigint[], ${w.runId}, 'run', ${w.origin}, ${readChat},
        ${at}::timestamptz, ${at}::timestamptz)
      returning id, version`;
    const r = rows[0] as { id: string; version: number };
    return {
      pageId: r.id,
      created: true,
      version: r.version,
      marked: readChat,
      linksLeftOut: leftOut,
    };
  } catch (err) {
    if (isUniqueViolation(err)) throw new ToolError("title_taken");
    throw err;
  }
}

/** Deletes a page and removes its id from every other page's links, in the caller's transaction. */
export async function deletePageRow(q: Q, id: string): Promise<boolean> {
  const rows = await q<{ id: string }[]>`
    delete from memory_pages where id = ${id} returning id`;
  if (rows.length === 0) return false;
  await q`
    update memory_pages set links = array_remove(links, ${id}::uuid)
    where ${id}::uuid = any(links)`;
  return true;
}

export async function sharedPageCount(q: Q, userId: string): Promise<number> {
  const rows = await q<{ n: number }[]>`
    select count(*)::int as n from memory_pages
    where scope = 'shared' and user_id = ${userId}`;
  return rows[0]?.n ?? 0;
}

/** A shared page of the user with this title (case-insensitive), other than `exceptId`. */
export async function sharedTitleTaken(
  q: Q,
  userId: string | null,
  title: string,
  exceptId: string | null = null,
): Promise<boolean> {
  const rows = await q`
    select 1 from memory_pages
    where scope = 'shared' and user_id = ${userId} and lower(title) = lower(${title})
      and (${exceptId}::uuid is null or id <> ${exceptId}::uuid)`;
  return rows.length > 0;
}

/** Ids among `ids` that are shared pages and still exist, in order. */
export async function existingSharedIds(
  q: Q,
  userId: string,
  ids: readonly string[],
): Promise<string[]> {
  const clean = ids.filter(isUuid);
  if (clean.length === 0) return [];
  const rows = await q<{ id: string }[]>`
    select id from memory_pages
    where scope = 'shared' and user_id = ${userId} and id = any(${clean}::uuid[])`;
  const there = new Set(rows.map((r) => r.id));
  return [...new Set(clean)].filter((id) => there.has(id));
}

/** The counts the pages gauge reads. */
export async function pageCounts(
  q: Q,
): Promise<{ scope: string; count: number }[]> {
  const rows = await q<{ scope: string; n: number }[]>`
    select scope, count(*)::int as n from memory_pages group by scope`;
  const out = new Map([
    ["private", 0],
    ["shared", 0],
  ]);
  for (const r of rows) out.set(r.scope, r.n);
  return [...out].map(([scope, count]) => ({ scope, count }));
}
