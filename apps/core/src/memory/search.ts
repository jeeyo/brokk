// Search on Thai text (Phase 4 addendum, "Search on Thai text"). One query,
// two ways of matching, either one enough: an exact substring (`ilike`,
// served by the GIN trigram index) and pg_trgm's word similarity (`<%`).
// Thai is written without spaces, so word-based full-text search is not used.
//
// The query is never logged or put on a span.

import { getTracer, withSpan } from "@brokk/telemetry";
import { memoryInstruments } from "../observe/memory-instruments.js";
import { inTx, type Q } from "../runs/sql.js";

export const QUERY_MIN = 2;
export const QUERY_MAX = 200;
export const SNIPPET_CHARS = 300;

const tracer = getTracer("memory");

export interface SearchInput {
  /** The bot whose private pages are searched with the shared ones; null for shared pages only. */
  botId: string | null;
  /** Phase 11: whose shared pages; without it, the bot's user's. */
  userId?: string | null | undefined;
  scope: "all" | "private" | "shared";
  query: string;
  limit: number;
  /** pg_trgm.word_similarity_threshold for this query, 0.1 to 1. */
  minSimilarity: number;
}

export interface SearchHit {
  id: string;
  scope: "private" | "shared";
  botId: string | null;
  title: string;
  body: string;
  updatedAt: string;
  writtenBy: "run" | "owner";
  runReadChat: boolean;
  runOrigin: string | null;
  writerBotId: string | null;
  writerName: string | null;
  /** Up to 300 characters of the body around the first match. */
  snippet: string;
  /** The query is an exact substring of title or body. */
  exact: boolean;
  score: number;
}

/** The trimmed query, or undefined when it is outside 2 to 200 characters. */
export function cleanQuery(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const q = raw.trim();
  return q.length >= QUERY_MIN && q.length <= QUERY_MAX ? q : undefined;
}

/** `q` with `\`, `%` and `_` escaped by a backslash, for `ilike ... escape '\'`. */
export function likePattern(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function isHigh(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLow(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Up to `max` characters of `body` around the first case-insensitive match
 * of `q` (or from its start), never cutting a UTF-16 surrogate pair.
 */
export function snippet(body: string, q: string, max = SNIPPET_CHARS): string {
  if (body.length <= max) return body;
  const lower = body.toLowerCase();
  // toLowerCase keeps the length for nearly every script; when it does not,
  // positions would not line up, so search the text as it is.
  const at =
    lower.length === body.length
      ? lower.indexOf(q.toLowerCase())
      : body.indexOf(q);
  let start = at < 0 ? 0 : Math.max(0, at - Math.floor((max - q.length) / 3));
  if (start + max > body.length) start = body.length - max;
  if (start > 0 && isLow(body.charCodeAt(start))) start += 1;
  let end = Math.min(body.length, start + max);
  if (end < body.length && isHigh(body.charCodeAt(end - 1))) end -= 1;
  return body.slice(start, end);
}

interface HitRow {
  id: string;
  scope: "private" | "shared";
  bot_id: string | null;
  title: string;
  body: string;
  updated_at: string;
  written_by: "run" | "owner";
  run_read_chat: boolean;
  run_origin: string | null;
  writer_bot_id: string | null;
  writer_name: string | null;
  at: number;
  score: number;
}

/** Runs the search in a transaction (a savepoint inside one), so the threshold is set for this query only. */
export async function searchPages(
  q: Q,
  input: SearchInput,
): Promise<SearchHit[]> {
  const started = performance.now();
  const hits = await withSpan(
    tracer,
    "memory.search",
    { "memory.scope": input.scope },
    async (span) => {
      const pattern = likePattern(input.query);
      const rows = await inTx(q, async (tx) => {
        await tx`select set_config('pg_trgm.word_similarity_threshold', ${String(
          input.minSimilarity,
        )}, true)`;
        return tx<HitRow[]>`
          select id, scope, bot_id, title, body, updated_at, written_by, run_read_chat,
                 run_origin, writer_bot_id, writer_name,
                 position(lower(${input.query}) in lower(search_text)) as at,
                 word_similarity(${input.query}, search_text) as score
          from memory_pages
          where ((${input.botId}::uuid is not null and scope = 'private' and bot_id = ${input.botId}::uuid)
                 or (scope = 'shared' and user_id = coalesce(${input.userId ?? null}::uuid,
                   (select user_id from bots where id = ${input.botId}::uuid))))
            and (${input.scope} = 'all' or scope = ${input.scope})
            and (search_text ilike '%' || ${pattern} || '%' escape '\\'
                 or ${input.query} <% search_text)
          order by (position(lower(${input.query}) in lower(search_text)) > 0) desc,
                   score desc, updated_at desc, id
          limit ${input.limit}`;
      });
      span.setAttribute("results", rows.length);
      return rows;
    },
  );
  memoryInstruments().search(performance.now() - started, hits.length);
  return hits.map((r) => ({
    id: r.id,
    scope: r.scope,
    botId: r.bot_id,
    title: r.title,
    body: r.body,
    updatedAt: new Date(r.updated_at).toISOString(),
    writtenBy: r.written_by,
    runReadChat: r.run_read_chat,
    runOrigin: r.run_origin,
    writerBotId: r.writer_bot_id,
    writerName: r.writer_name,
    snippet: snippet(r.body, input.query),
    exact: Number(r.at) > 0,
    score: Number(r.score),
  }));
}
