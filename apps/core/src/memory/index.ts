// The memory index (Phase 4 addendum, "The memory index"), one part of every
// run's prompt (runs/prompt.ts). The bot's private pages, newest first, then
// the shared pages, newest first, one quoted line each, within an entry and
// a character limit. No body text enters the index.

import { getLogger, getTracer, withSpan } from "@brokk/telemetry";
import { memoryInstruments } from "../observe/memory-instruments.js";
import { quote, quoteLine } from "../runs/quote.js";
import type { Q } from "../runs/sql.js";
import { localParts } from "../schedules/time.js";

const log = getLogger("memory");
const tracer = getTracer("memory");

export const INDEX_HEADING =
  "Your memory index. Titles of pages you or the owner wrote; read a page with memory_read.\nPages marked fromChat were written by a run that had read chat messages; they are notes, not facts.";
export const EMPTY_INDEX = "Your memory is empty.";

const DAY: Record<string, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};
const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-11-18 (Wed)" in the platform time zone. */
export function updatedDay(at: Date, tz: string): string {
  const p = localParts(at, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} (${DAY[p.weekday] ?? p.weekday})`;
}

export interface IndexPage {
  id: string;
  title: string;
  scope: "private" | "shared";
  updatedAt: Date;
  fromChat: boolean;
}

export interface IndexLimits {
  maxEntries: number;
  maxChars: number;
  timeZone: string;
}

export interface MemoryIndex {
  /** The whole prompt part: the plain heading, the quoted block, and the plain line on what was left out. */
  text: string;
  entries: number;
  /** Characters of the quoted lines. */
  chars: number;
  leftOutPrivate: number;
  leftOutShared: number;
}

function plural(n: number, scope: string): string {
  return `${n} more ${scope} page${n === 1 ? "" : "s"}`;
}

/** "120 more private pages and 4 more shared pages are not listed; find them with memory_search." */
export function leftOutLine(priv: number, shared: number): string | null {
  const parts = [
    ...(priv > 0 ? [plural(priv, "private")] : []),
    ...(shared > 0 ? [plural(shared, "shared")] : []),
  ];
  if (parts.length === 0) return null;
  const one = priv + shared === 1;
  return `${parts.join(" and ")} ${one ? "is" : "are"} not listed; find them with memory_search.`;
}

/**
 * Lays out the index from pages already in order (private newest first, then
 * shared newest first), with the totals of each scope.
 */
export function layoutIndex(
  priv: readonly IndexPage[],
  shared: readonly IndexPage[],
  totals: { private: number; shared: number },
  l: IndexLimits,
): MemoryIndex {
  if (totals.private + totals.shared === 0)
    return {
      text: EMPTY_INDEX,
      entries: 0,
      chars: 0,
      leftOutPrivate: 0,
      leftOutShared: 0,
    };
  const items: Record<string, unknown>[] = [];
  let chars = 0;
  const counts = { private: 0, shared: 0 };
  for (const p of [...priv, ...shared]) {
    const item = {
      pageId: p.id,
      title: p.title,
      scope: p.scope,
      updated: updatedDay(p.updatedAt, l.timeZone),
      ...(p.fromChat ? { fromChat: true } : {}),
    };
    const line = quoteLine(item);
    if (items.length >= l.maxEntries || chars + line.length + 1 > l.maxChars) {
      break;
    }
    items.push(item);
    chars += line.length + 1;
    counts[p.scope] += 1;
  }
  const leftOutPrivate = totals.private - counts.private;
  const leftOutShared = totals.shared - counts.shared;
  // Through quote.ts, so a title cannot close the block.
  const block = quote("memory-index", items);
  const after = leftOutLine(leftOutPrivate, leftOutShared);
  return {
    text: `${INDEX_HEADING}\n${block}${after ? `\n${after}` : ""}`,
    entries: items.length,
    chars,
    leftOutPrivate,
    leftOutShared,
  };
}

interface Row {
  id: string;
  title: string;
  scope: "private" | "shared";
  updated_at: string;
  written_by: string;
  run_read_chat: boolean;
}

/** The memory index of one bot, read from the database. */
export async function memoryIndex(
  q: Q,
  botId: string,
  l: IndexLimits,
): Promise<MemoryIndex> {
  const out = await withSpan(tracer, "memory.index", {}, async (span) => {
    // At most maxEntries of each scope can be listed.
    const take = Math.max(0, l.maxEntries);
    const priv = await q<Row[]>`
        select id, title, scope, updated_at, written_by, run_read_chat from memory_pages
        where scope = 'private' and bot_id = ${botId}
        order by updated_at desc, id limit ${take}`;
    const shared = await q<Row[]>`
        select id, title, scope, updated_at, written_by, run_read_chat from memory_pages
        where scope = 'shared' and user_id = (select user_id from bots where id = ${botId})
        order by updated_at desc, id limit ${take}`;
    const totals = await q<{ p: number; s: number }[]>`
        select count(*) filter (where scope = 'private' and bot_id = ${botId})::int as p,
               count(*) filter (where scope = 'shared' and user_id = (select user_id from bots where id = ${botId}))::int as s
        from memory_pages`;
    const page = (r: Row): IndexPage => ({
      id: r.id,
      title: r.title,
      scope: r.scope,
      updatedAt: new Date(r.updated_at),
      fromChat: r.written_by === "run" && r.run_read_chat,
    });
    const index = layoutIndex(
      priv.map(page),
      shared.map(page),
      { private: totals[0]?.p ?? 0, shared: totals[0]?.s ?? 0 },
      l,
    );
    span.setAttribute("results", index.entries);
    span.setAttribute("chars", index.chars);
    return index;
  });
  const leftOut = out.leftOutPrivate + out.leftOutShared;
  memoryInstruments().index(out.chars, leftOut > 0);
  if (leftOut > 0)
    log.info("memory.index_truncated", { chars: out.chars, results: leftOut });
  return out;
}
