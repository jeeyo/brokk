// The memory service the routes call (memory/types.ts): the owner reads,
// corrects and deletes any page on a bot's Memory page. Corrections need no
// card (the design: "The owner can read, correct and delete any page").

import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { memoryInstruments } from "../observe/memory-instruments.js";
import { clampLimit } from "../requests/store.js";
import type { RunsContext } from "../runs/context.js";
import { iso, isUuid, num, type Q } from "../runs/sql.js";
import { ServiceError } from "../services.js";
import {
  cleanText,
  cleanTitle,
  deletePageRow,
  isMarked,
  linkTitles,
  MEMORY_LINKS_MAX,
  pageById,
  pageCounts,
  type PageRow,
} from "./pages.js";
import { cleanQuery, searchPages } from "./search.js";
import type {
  MemoryFilter,
  MemoryPageSummary,
  MemoryPageView,
  MemoryService,
  MemorySourceMessage,
  MemoryUpdate,
} from "./types.js";

const log = getLogger("memory");

/** At most this many results for a search on the Memory page. */
export const SEARCH_MAX = 50;

const isoText = (v: string | Date) => new Date(v).toISOString();

export function summaryOf(p: PageRow): MemoryPageSummary {
  return {
    id: p.id,
    scope: p.scope,
    botId: p.bot_id,
    writer:
      p.scope === "shared"
        ? { botId: p.writer_bot_id, name: p.writer_name }
        : null,
    title: p.title,
    chars: p.body.length,
    writtenBy: p.written_by,
    runOrigin: p.run_origin,
    marked: isMarked(p),
    updatedAt: isoText(p.updated_at),
  };
}

/** The bot exists (and, with a user, is theirs: someone else's bot is unknown). */
async function botExists(
  q: Q,
  id: string,
  userId: string | undefined,
): Promise<boolean> {
  return (
    (
      await q`select 1 from bots where id = ${id}
        and (${userId ?? null}::uuid is null or user_id = ${userId ?? null}::uuid)`
    ).length > 0
  );
}

export async function listPages(
  q: Q,
  f: MemoryFilter,
  minSimilarity: number,
): Promise<MemoryPageSummary[]> {
  let botId: string | null = null;
  if (f.botId !== undefined && f.botId !== "") {
    if (!isUuid(f.botId) || !(await botExists(q, f.botId, f.userId)))
      throw new ServiceError("bad_input", "botId");
    botId = f.botId;
  }
  const scopeIn = f.scope ?? "all";
  if (scopeIn !== "all" && scopeIn !== "private" && scopeIn !== "shared")
    throw new ServiceError("bad_input", "scope");
  // Without a bot: shared pages only.
  const scope = botId === null ? "shared" : scopeIn;

  if (f.q !== undefined && f.q !== "") {
    const query = cleanQuery(f.q);
    if (query === undefined) throw new ServiceError("bad_input", "q");
    const hits = await searchPages(q, {
      botId,
      userId: f.userId ?? null,
      scope,
      query,
      limit: Math.min(clampLimit(f.limit, SEARCH_MAX), SEARCH_MAX),
      minSimilarity,
    });
    const ids = hits.map((h) => h.id);
    if (ids.length === 0) return [];
    const rows = await q<PageRow[]>`
      select * from memory_pages where id = any(${ids}::uuid[])`;
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const r = byId.get(id);
      return r ? [summaryOf(r)] : [];
    });
  }

  const limit = clampLimit(f.limit);
  let before: string | null = null;
  if (f.before !== undefined && f.before !== "") {
    if (isUuid(f.before)) {
      const at = await q<{ at: string }[]>`
        select updated_at as at from memory_pages where id = ${f.before}`;
      if (!at[0]) throw new ServiceError("bad_input", "before");
      before = isoText(at[0].at);
    } else {
      const t = Date.parse(f.before);
      if (Number.isNaN(t)) throw new ServiceError("bad_input", "before");
      before = new Date(t).toISOString();
    }
  }
  const rows = await q<PageRow[]>`
    select * from memory_pages
    where ((${botId}::uuid is not null and scope = 'private' and bot_id = ${botId}::uuid)
           or (scope = 'shared' and user_id = coalesce(${f.userId ?? null}::uuid,
             (select user_id from bots where id = ${botId}::uuid))))
      and (${scope} = 'all' or scope = ${scope})
      and (${before}::timestamptz is null or updated_at < ${before}::timestamptz)
    order by updated_at desc, id
    limit ${limit}`;
  return rows.map(summaryOf);
}

export async function pageView(q: Q, id: string): Promise<MemoryPageView> {
  const p = await pageById(q, id);
  if (!p) throw new ServiceError("not_found");
  const links = await linkTitles(q, p.links);
  const seqs = p.source_event_seqs.map(num);
  const events = seqs.length
    ? await q<
        {
          seq: string;
          chat_name: string | null;
          sender_name: string | null;
          sent_at: string;
          body: string | null;
        }[]
      >`select seq, chat_name, sender_name, sent_at, body from events
        where seq = any(${seqs}::bigint[]) order by sent_at, seq`
    : [];
  const messages: MemorySourceMessage[] = events.map((e) => ({
    chatName: e.chat_name,
    senderName: e.sender_name,
    sentAt: isoText(e.sent_at),
    text: e.body,
  }));
  return {
    ...summaryOf(p),
    text: p.body,
    links,
    version: p.version,
    source: {
      runId: p.source_run_id,
      requestId: p.source_request_id,
      eventCount: seqs.length,
      messages,
      messagesGone: seqs.length - events.length,
    },
    createdAt: isoText(p.created_at),
  };
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "23505";
}

export async function correctPage(
  q: Q,
  id: string,
  input: MemoryUpdate,
  pageMaxChars: number,
): Promise<void> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ServiceError("bad_input");
  const body = input as unknown as Record<string, unknown>;
  const version = body["version"];
  if (typeof version !== "number" || !Number.isInteger(version))
    throw new ServiceError("bad_input", "version");
  let title: string | undefined;
  if (body["title"] !== undefined) {
    title = cleanTitle(body["title"]);
    if (title === undefined) throw new ServiceError("bad_input", "title");
  }
  let text: string | undefined;
  if (body["text"] !== undefined) {
    text = cleanText(body["text"], pageMaxChars);
    if (text === undefined) throw new ServiceError("bad_input", "text");
  }
  let links: string[] | undefined;
  if (body["links"] !== undefined) {
    const l = body["links"];
    if (
      !Array.isArray(l) ||
      l.length > MEMORY_LINKS_MAX ||
      l.some((x) => !isUuid(x) || x === id)
    )
      throw new ServiceError("bad_input", "links");
    links = [...new Set(l as string[])];
  }

  const p = await pageById(q, id, true);
  if (!p) throw new ServiceError("not_found");
  if (p.version !== version) throw new ServiceError("conflict");
  if (links && links.length) {
    // The same scope (and bot, for a private page) or a shared page.
    const rows = await q<
      { id: string; scope: string; bot_id: string | null; user_id: string }[]
    >`
      select id, scope, bot_id, user_id from memory_pages where id = any(${links}::uuid[])`;
    const ok = new Set(
      rows
        .filter(
          (r) =>
            (r.scope === "shared" && r.user_id === p.user_id) ||
            (p.scope === "private" && r.bot_id === p.bot_id),
        )
        .map((r) => r.id),
    );
    if (links.some((l) => !ok.has(l)))
      throw new ServiceError("bad_input", "links");
  }
  try {
    await q`
      update memory_pages set
        title = ${title ?? p.title}, body = ${text ?? p.body},
        links = ${links ?? p.links}::uuid[],
        written_by = 'owner', run_origin = null, run_read_chat = false,
        version = version + 1, updated_at = ${iso(now())}::timestamptz
      where id = ${id}`;
  } catch (err) {
    if (isUniqueViolation(err)) throw new ServiceError("conflict", "title");
    throw err;
  }
}

export function createMemoryService(ctx: RunsContext): MemoryService {
  const sql = ctx.sql;
  memoryInstruments().countPagesWith(() => pageCounts(sql));
  return {
    list: (f) => listPages(sql, f, ctx.config.memorySearchMinSimilarity),
    get: (id) => pageView(sql, id),
    async update(id, input) {
      if (!isUuid(id)) throw new ServiceError("not_found");
      await sql.begin((tx) =>
        correctPage(tx, id, input, ctx.config.memoryPageMaxChars),
      );
      const view = await pageView(sql, id);
      log.info("memory.corrected", {
        "memory.page_id": id,
        "memory.scope": view.scope,
      });
      return view;
    },
    async remove(id) {
      if (!isUuid(id)) throw new ServiceError("not_found");
      const gone = await sql.begin(async (tx) => {
        const p = await pageById(tx, id, true);
        if (!p) return undefined;
        await deletePageRow(tx, id);
        return p.scope;
      });
      if (!gone) throw new ServiceError("not_found");
      log.info("memory.deleted", {
        "memory.page_id": id,
        "memory.scope": gone,
      });
    },
  };
}
