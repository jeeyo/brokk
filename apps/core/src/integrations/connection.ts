// Disconnect detection from heartbeat rows (the connection log).
//
// An event source writes one heartbeat row a minute, and only after a
// successful exchange with its outside service. Any stretch of more than two
// minutes without a row is a disconnected period. This works while the
// integration's own process is down, because only the database is read.
//
// Used by GET /api/integrations (the banner and the Integrations page), the
// brokk.integration.* gauges, and from Phase 3 the coverage stamp. Times come
// from clock.ts so tests can move them.
//
// Phase 11: heartbeats are per account (a brokk user's id), so every read
// names the account: one user's LINE being disconnected says nothing about
// another's.

import type { DbClient } from "@brokk/db";
import { now } from "../clock.js";
import { asDate } from "./dates.js";

/** A stretch longer than this without a heartbeat is a disconnection. */
export const GAP_MS = 120_000;
/** How far before `from` rows are read, so a gap that began just before the window is seen. */
export const LOOKBACK_MS = 120_000;

export interface DisconnectedPeriod {
  from: Date;
  to: Date;
  /** The period reaches `to`: no heartbeat has arrived since it began. */
  ongoing: boolean;
  /** There is no heartbeat at all before `to`. */
  neverConnected: boolean;
}

export type ConnectionState =
  | { state: "connected"; lastHeartbeatAt: Date }
  | { state: "disconnected"; lastHeartbeatAt: Date; since: Date }
  | { state: "never_connected" };

/** Where heartbeat times are read from: the `heartbeats` table in production. */
export interface HeartbeatReader {
  /** Heartbeat times of `integration` for `account` with from <= at <= to, oldest first. */
  between(
    integration: string,
    account: string,
    from: Date,
    to: Date,
  ): Promise<Date[]>;
  /** The latest heartbeat time of `integration` for `account` at or before `at`. */
  latestAtOrBefore(
    integration: string,
    account: string,
    at: Date,
  ): Promise<Date | undefined>;
  /** The latest heartbeat of every account of `integration` at or before `at`. */
  latestPerAccount(integration: string, at: Date): Promise<Map<string, Date>>;
}

/**
 * The disconnected periods given the heartbeat times (oldest first) of the
 * window from `from` minus two minutes to `to`, and the latest heartbeat
 * before that window, if any. Pure; exported for tests.
 */
export function periodsFromHeartbeats(
  times: readonly Date[],
  earlier: Date | undefined,
  from: Date,
  to: Date,
): DisconnectedPeriod[] {
  const rows = [...(earlier ? [earlier] : []), ...times]
    .filter((t) => t.getTime() <= to.getTime())
    .sort((a, b) => a.getTime() - b.getTime());
  if (rows.length === 0) {
    return [{ from, to, ongoing: true, neverConnected: true }];
  }
  const out: DisconnectedPeriod[] = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1] as Date;
    const b = rows[i] as Date;
    if (b.getTime() - a.getTime() > GAP_MS) {
      out.push({ from: a, to: b, ongoing: false, neverConnected: false });
    }
  }
  const last = rows[rows.length - 1] as Date;
  if (to.getTime() - last.getTime() > GAP_MS) {
    out.push({ from: last, to, ongoing: true, neverConnected: false });
  }
  return out;
}

/** Every stretch of more than two minutes without a heartbeat between `from` and `to`. */
export async function disconnectedPeriods(
  reader: HeartbeatReader,
  integration: string,
  account: string,
  from: Date,
  to: Date,
): Promise<DisconnectedPeriod[]> {
  const start = new Date(from.getTime() - LOOKBACK_MS);
  const [times, earlier] = await Promise.all([
    reader.between(integration, account, start, to),
    reader.latestAtOrBefore(
      integration,
      account,
      new Date(start.getTime() - 1),
    ),
  ]);
  return periodsFromHeartbeats(times, earlier, from, to);
}

/** Connected when the latest heartbeat is within two minutes of now. */
export async function currentState(
  reader: HeartbeatReader,
  integration: string,
  account: string,
): Promise<ConnectionState> {
  const at = now();
  return stateAt(await reader.latestAtOrBefore(integration, account, at), at);
}

/** The connection state given the latest heartbeat at or before `at`. Pure. */
export function stateAt(latest: Date | undefined, at: Date): ConnectionState {
  if (!latest) return { state: "never_connected" };
  if (at.getTime() - latest.getTime() <= GAP_MS) {
    return { state: "connected", lastHeartbeatAt: latest };
  }
  return { state: "disconnected", lastHeartbeatAt: latest, since: latest };
}

/** Reads the `heartbeats` table with brokk-core's own account. */
// Dates go in as ISO text: Drizzle replaces the shared client's date
// serializers as well as its parsers.
export function dbHeartbeatReader(sql: DbClient["sql"]): HeartbeatReader {
  return {
    async between(integration, account, from, to) {
      const rows = await sql<{ at: Date | string }[]>`
        select at from heartbeats
        where integration = ${integration} and account = ${account}
          and at >= ${from.toISOString()}::timestamptz
          and at <= ${to.toISOString()}::timestamptz
        order by at`;
      return rows.map((r) => asDate(r.at));
    },
    async latestAtOrBefore(integration, account, at) {
      const rows = await sql<{ at: Date | string }[]>`
        select at from heartbeats
        where integration = ${integration} and account = ${account}
          and at <= ${at.toISOString()}::timestamptz
        order by at desc limit 1`;
      return rows[0] === undefined ? undefined : asDate(rows[0].at);
    },
    async latestPerAccount(integration, at) {
      const rows = await sql<{ account: string; at: Date | string }[]>`
        select account, max(at) as at from heartbeats
        where integration = ${integration} and at <= ${at.toISOString()}::timestamptz
        group by account`;
      return new Map(rows.map((r) => [r.account, asDate(r.at)]));
    },
  };
}
