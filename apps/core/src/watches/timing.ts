// How often watches check an integration, and in which hours (Phase 13). The
// admin sets both for each integration; what they have not set comes from the
// integration's hints, then the defaults. Kept in `platform_state`, one row
// for each integration with only the fields the admin changed.

import { watchableReads, watchesEvents } from "@brokk/integration-api";
import { now } from "../clock.js";
import { iso, json, type Q, type Sql } from "../runs/sql.js";
import { ServiceError } from "../services.js";
import { watchAccess } from "./access.js";
import { checkHours, type WatchHours } from "./source.js";

export const EVERY_MINUTES_DEFAULT = 5;
export const EVERY_MINUTES_MAX = 1440;

const KEY = "watch_timing:";

interface Saved {
  everyMinutes?: number;
  hours?: WatchHours | null;
}

export interface WatchTiming {
  /** The fewest minutes between checks. */
  fewestMinutes: number;
  /** For a watch whose owner did not say. */
  everyMinutes: number;
  hours: WatchHours | null;
}

/** As the admin sees it. */
export interface WatchTimingView {
  integration: string;
  title: string;
  everyMinutes: number;
  hours: WatchHours | null;
}

function timing(integration: string, saved: Saved): WatchTiming {
  const hints = watchAccess()?.declaration(integration)?.watch;
  const least = hints?.minMinutes ?? 1;
  return {
    fewestMinutes: saved.everyMinutes ?? least,
    everyMinutes: saved.everyMinutes ?? Math.max(least, EVERY_MINUTES_DEFAULT),
    hours: saved.hours === undefined ? (hints?.hours ?? null) : saved.hours,
  };
}

/** Every integration's timing, by name. */
export async function watchTimings(
  q: Q,
): Promise<(integration: string) => WatchTiming> {
  const rows = await q<{ key: string; value: Saved }[]>`
    select key, value from platform_state where starts_with(key, ${KEY})`;
  const saved = new Map(rows.map((r) => [r.key.slice(KEY.length), r.value]));
  return (integration) => timing(integration, saved.get(integration) ?? {});
}

/** The integrations a watch can look at, with their timing. */
export async function listWatchTiming(q: Q): Promise<WatchTimingView[]> {
  const access = watchAccess();
  if (!access) return [];
  const of = await watchTimings(q);
  return access.names().flatMap((integration) => {
    const d = access.declaration(integration);
    if (!d || (!watchesEvents(d) && watchableReads(d).length === 0)) return [];
    const { everyMinutes, hours } = of(integration);
    return [{ integration, title: d.title, everyMinutes, hours }];
  });
}

function checkTiming(body: unknown): Saved {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new ServiceError("bad_input");
  const out: Saved = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === "hours") out.hours = checkHours(v);
    else if (
      k === "everyMinutes" &&
      typeof v === "number" &&
      Number.isInteger(v) &&
      v >= 1 &&
      v <= EVERY_MINUTES_MAX
    )
      out.everyMinutes = v;
    else throw new ServiceError("bad_input", k);
  }
  return out;
}

/**
 * The admin changes an integration's timing (either field; the other stays).
 * Watches that had the old value move to the new one, and none checks more
 * often than it. A watch with its own slower interval or hours keeps them.
 */
export async function setWatchTiming(
  sql: Sql,
  integration: string,
  body: unknown,
): Promise<WatchTimingView> {
  const change = checkTiming(body);
  return sql.begin(async (q) => {
    const find = async () =>
      (await listWatchTiming(q)).find((t) => t.integration === integration);
    const old = await find();
    if (!old) throw new ServiceError("not_found");
    await q`
      insert into platform_state (key, value, updated_at)
      values (${KEY + integration}, ${json(change)}::jsonb, ${iso(now())}::timestamptz)
      on conflict (key) do update set value = platform_state.value || excluded.value,
        updated_at = excluded.updated_at`;
    // `updated_at` stays: what a check is judging now is still of this watch.
    if (change.everyMinutes !== undefined)
      await q`
        update watches set every_minutes = ${change.everyMinutes}
        where source->>'integration' = ${integration}
          and (every_minutes = ${old.everyMinutes} or every_minutes < ${change.everyMinutes})`;
    if (change.hours !== undefined) {
      const hours = (h: WatchHours | null) => (h === null ? null : json(h));
      await q`
        update watches set hours = ${hours(change.hours)}::jsonb
        where source->>'integration' = ${integration}
          and hours is not distinct from ${hours(old.hours)}::jsonb`;
    }
    return (await find()) as WatchTimingView;
  });
}
