// The coverage stamp (addendum, "Coverage stamp"): built from the run's
// `run_reads` rows and the disconnected periods when a feed post or alert is
// stored, and turned into the one text the web UI shows.

import { now } from "../clock.js";
import {
  disconnectedPeriods,
  type HeartbeatReader,
} from "../integrations/connection.js";
import { num, type Q } from "../runs/sql.js";
import {
  dayMonthTime,
  hhmm,
  isoWithOffset,
  sameLocalDay,
} from "../schedules/time.js";
import type { Coverage, CoverageLine, StampView } from "../services.js";

export interface ReadRow {
  integration: string;
  window_from: string;
  window_to: string;
  event_seqs: (string | number)[];
  chat_ids: string[];
  late_seqs: (string | number)[];
  left_out: number;
}

export interface CombinedReads {
  integration: string;
  from: string;
  to: string;
  messages: number;
  chats: number;
  leftOut: number;
  lateSeqs: number[];
}

/** Combines read rows into one line per integration (late times and disconnections added later). */
export function combineReads(rows: readonly ReadRow[]): CombinedReads[] {
  const by = new Map<string, ReadRow[]>();
  for (const r of rows)
    by.set(r.integration, [...(by.get(r.integration) ?? []), r]);
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([integration, rs]) => {
      const from = Math.min(
        ...rs.map((r) => new Date(r.window_from).getTime()),
      );
      const to = Math.max(...rs.map((r) => new Date(r.window_to).getTime()));
      const seqs = new Set(rs.flatMap((r) => r.event_seqs.map(Number)));
      const chats = new Set(rs.flatMap((r) => r.chat_ids));
      const late = [...new Set(rs.flatMap((r) => r.late_seqs.map(Number)))];
      return {
        integration,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        messages: seqs.size,
        chats: chats.size,
        leftOut: rs.reduce((n, r) => n + num(r.left_out), 0),
        lateSeqs: late,
      };
    });
}

export interface StampDeps {
  heartbeats: HeartbeatReader;
  timeZone: string;
}

/** Builds the stamp for a run, now. */
export async function buildStamp(
  q: Q,
  runId: string,
  deps: StampDeps,
): Promise<Coverage> {
  const rows = await q<ReadRow[]>`
    select integration, window_from, window_to, event_seqs, chat_ids, late_seqs, left_out
    from run_reads where run_id = ${runId} order by id`;
  const built = now();
  if (rows.length === 0) {
    return {
      version: 1,
      builtAt: isoWithOffset(built, deps.timeZone),
      nothing: true,
      lines: [],
    };
  }
  // Phase 11: the disconnections are those of the run's user's sign-in.
  const [owner] = await q<{ user_id: string }[]>`
    select b.user_id from runs r join bots b on b.id = r.bot_id
    where r.id = ${runId}`;
  const account = owner?.user_id ?? "";
  const lines: CoverageLine[] = [];
  for (const c of combineReads(rows)) {
    let late: CoverageLine["late"] = { count: 0, sentFrom: null, sentTo: null };
    if (c.lateSeqs.length > 0) {
      const r = await q<{ min: string | null; max: string | null }[]>`
        select min(sent_at) as min, max(sent_at) as max from events
        where seq = any(${c.lateSeqs}::bigint[])`;
      late = {
        count: c.lateSeqs.length,
        sentFrom: r[0]?.min
          ? isoWithOffset(new Date(r[0].min), deps.timeZone)
          : null,
        sentTo: r[0]?.max
          ? isoWithOffset(new Date(r[0].max), deps.timeZone)
          : null,
      };
    }
    const periods = await disconnectedPeriods(
      deps.heartbeats,
      c.integration,
      account,
      new Date(c.from),
      new Date(c.to),
    );
    lines.push({
      integration: c.integration,
      from: isoWithOffset(new Date(c.from), deps.timeZone),
      to: isoWithOffset(new Date(c.to), deps.timeZone),
      messages: c.messages,
      chats: c.chats,
      late,
      leftOut: c.leftOut,
      disconnected: periods.map((p) => ({
        from: isoWithOffset(p.from, deps.timeZone),
        to: isoWithOffset(p.to, deps.timeZone),
        ongoing: p.ongoing,
      })),
    });
  }
  return {
    version: 1,
    builtAt: isoWithOffset(built, deps.timeZone),
    nothing: false,
    lines,
  };
}

const DISPLAY: Record<string, string> = {
  line: "LINE",
  caldav: "Calendar",
  freshrss: "FreshRSS",
};

/** Phase 10: what an integration's events and their groups are called. */
export const UNITS: Record<string, { item: string; group: string }> = {
  freshrss: { item: "article", group: "feed" },
};
const DEFAULT_UNITS = { item: "message", group: "chat" };

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The stamp in words, in the platform time zone (addendum, "Coverage stamp"). */
export function stampText(
  c: Coverage,
  tz: string,
  messageLimit: number,
  at: Date = now(),
): string {
  if (c.nothing || c.lines.length === 0)
    return "Read no messages from any integration.";
  return c.lines
    .map((l) => {
      const from = new Date(l.from);
      const to = new Date(l.to);
      const withDates =
        !sameLocalDay(from, to, tz) || !sameLocalDay(to, at, tz);
      const t = (d: Date) => (withDates ? dayMonthTime(d, tz) : hhmm(d, tz));
      const u = UNITS[l.integration] ?? DEFAULT_UNITS;
      let s = `${DISPLAY[l.integration] ?? l.integration}, ${t(from)} to ${t(to)}, ${plural(
        l.messages,
        u.item,
      )} in ${plural(l.chats, u.group)}`;
      const gaps = l.disconnected.map((p) =>
        p.ongoing || p.to === null
          ? `since ${t(new Date(p.from))}`
          : `${t(new Date(p.from))} to ${t(new Date(p.to))}`,
      );
      if (gaps.length) s += `, disconnected ${gaps.join(" and ")}`;
      if (l.late.count > 0) {
        s += `; ${plural(l.late.count, "late arrival")}`;
        if (l.late.sentFrom && l.late.sentTo) {
          s += ` sent ${t(new Date(l.late.sentFrom))} to ${t(new Date(l.late.sentTo))}`;
        }
      }
      if (l.leftOut > 0) {
        s += `; ${plural(l.leftOut, "older message")} left out (limit ${messageLimit})`;
      }
      return s;
    })
    .join("\n");
}

export function stampView(
  c: Coverage,
  tz: string,
  messageLimit: number,
): StampView {
  return { text: stampText(c, tz, messageLimit), lines: c.lines };
}
