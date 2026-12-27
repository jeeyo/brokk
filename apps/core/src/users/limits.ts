// Phase 11 step 3: per-user limits and usage (packages/db/src/schema/limits.ts).
//
// A user with no `user_limits` row has the defaults: the admin's (in
// platform_state `user_limit_defaults`), else DEFAULT_LIMITS. "Today" is the
// platform's day (BROKK_TIME_ZONE): the daily limit resets at its midnight.

import { now } from "../clock.js";
import type { Q } from "../runs/sql.js";
import { ServiceError } from "../services.js";

export interface Limits {
  runsPerDay: number;
  attachmentMb: number;
}

export const DEFAULT_LIMITS: Limits = {
  runsPerDay: 200,
  attachmentMb: 500,
};

const DEFAULTS_KEY = "user_limit_defaults";
/** Upper bounds an admin may set, so a typo cannot open the floodgates. */
const MAX: Limits = {
  runsPerDay: 10_000,
  attachmentMb: 100_000,
};
const MIN: Limits = { runsPerDay: 0, attachmentMb: 0 };

let timeZone = "UTC";

/** The platform's time zone, for the day the daily limit counts (main.ts). */
export function setLimitsTimeZone(tz: string): void {
  timeZone = tz;
}

/** The start of the platform's today and of this month, as SQL-ready ISO strings. */
async function periodStarts(q: Q): Promise<{ day: string; month: string }> {
  const at = now().toISOString();
  const [r] = await q<{ day: string | Date; month: string | Date }[]>`
    select
      date_trunc('day', ${at}::timestamptz at time zone ${timeZone}) at time zone ${timeZone} as day,
      date_trunc('month', ${at}::timestamptz at time zone ${timeZone}) at time zone ${timeZone} as month`;
  return {
    day: new Date(r?.day ?? at).toISOString(),
    month: new Date(r?.month ?? at).toISOString(),
  };
}

/** Checks a body of limits: every key known, each a whole number in range. */
export function checkLimits(body: unknown, partial: boolean): Partial<Limits> {
  const b = (body ?? {}) as Record<string, unknown>;
  const out: Partial<Limits> = {};
  for (const k of Object.keys(b)) {
    if (!(k in DEFAULT_LIMITS)) throw new ServiceError("bad_input", k);
    const key = k as keyof Limits;
    const v = b[k];
    if (
      typeof v !== "number" ||
      !Number.isInteger(v) ||
      v < MIN[key] ||
      v > MAX[key]
    )
      throw new ServiceError("bad_input", k);
    out[key] = v;
  }
  if (!partial)
    for (const k of Object.keys(DEFAULT_LIMITS))
      if (!(k in out)) throw new ServiceError("bad_input", k);
  return out;
}

export async function limitDefaults(q: Q): Promise<Limits> {
  const [r] = await q<{ value: Partial<Limits> }[]>`
    select value from platform_state where key = ${DEFAULTS_KEY}`;
  return { ...DEFAULT_LIMITS, ...(r?.value ?? {}) };
}

export async function setLimitDefaults(q: Q, body: unknown): Promise<Limits> {
  const next = { ...(await limitDefaults(q)), ...checkLimits(body, true) };
  await q`
    insert into platform_state (key, value, updated_at)
    values (${DEFAULTS_KEY}, ${JSON.stringify(next)}::jsonb, ${now().toISOString()}::timestamptz)
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`;
  return next;
}

/** A user's limits: their row, else the defaults. */
export async function limitsOf(q: Q, userId: string): Promise<Limits> {
  const [r] = await q<
    { runs_per_day: number; attachment_mb: number }[]
  >`select runs_per_day, attachment_mb from user_limits where user_id = ${userId}`;
  if (!r) return limitDefaults(q);
  return {
    runsPerDay: r.runs_per_day,
    attachmentMb: r.attachment_mb,
  };
}

/** The admin changes a user's limits (any of them; the rest stay). */
export async function setLimits(
  q: Q,
  userId: string,
  body: unknown,
): Promise<Limits> {
  const exists = await q`select 1 from users where id = ${userId}`;
  if (exists.length === 0) throw new ServiceError("not_found");
  const next = { ...(await limitsOf(q, userId)), ...checkLimits(body, true) };
  await q`
    insert into user_limits (user_id, runs_per_day, attachment_mb, updated_at)
    values (${userId}, ${next.runsPerDay}, ${next.attachmentMb},
      ${now().toISOString()}::timestamptz)
    on conflict (user_id) do update set runs_per_day = excluded.runs_per_day, attachment_mb = excluded.attachment_mb,
      updated_at = excluded.updated_at`;
  return next;
}

/**
 * Whether the bot's user has used their runs for today. Refused runs
 * (skipped for the limit) and runs skipped by a late timer do not count.
 */
export async function dailyLimitOf(
  q: Q,
  botId: string,
): Promise<{ reached: boolean; limit: number }> {
  const [b] = await q<{ user_id: string }[]>`
    select user_id from bots where id = ${botId}`;
  if (!b) return { reached: false, limit: 0 };
  const limits = await limitsOf(q, b.user_id);
  const { day } = await periodStarts(q);
  const [c] = await q<{ n: number }[]>`
    select count(*)::int as n from runs r join bots x on x.id = r.bot_id
    where x.user_id = ${b.user_id} and r.queued_at >= ${day}::timestamptz
      and r.status <> 'skipped'`;
  return {
    reached: (c?.n ?? 0) >= limits.runsPerDay,
    limit: limits.runsPerDay,
  };
}

/** Whether the user's attached files may grow by `bytes`. */
export async function attachmentRoom(
  q: Q,
  botId: string,
  bytes: number,
): Promise<boolean> {
  const [b] = await q<{ user_id: string }[]>`
    select user_id from bots where id = ${botId}`;
  if (!b) return false;
  const limits = await limitsOf(q, b.user_id);
  const [s] = await q<{ n: string | number }[]>`
    select coalesce(sum(f.size), 0) as n from bot_files f join bots x on x.id = f.bot_id
    where x.user_id = ${b.user_id}`;
  return Number(s?.n ?? 0) + bytes <= limits.attachmentMb * 1024 * 1024;
}

export interface Usage {
  limits: Limits;
  today: { runs: number; tokens: number; sandboxMinutes: number };
  month: { runs: number; tokens: number; sandboxMinutes: number };
  attachmentMb: number;
}

/** A user's use today and this month, with their limits. */
export async function usageOf(q: Q, userId: string): Promise<Usage> {
  const { day, month } = await periodStarts(q);
  const at = now().toISOString();
  const runs = async (from: string) => {
    const [r] = await q<{ n: number; tokens: string | number | null }[]>`
      select count(*)::int as n,
        coalesce(sum(coalesce(r.tokens_in, 0) + coalesce(r.tokens_out, 0)), 0) as tokens
      from runs r join bots b on b.id = r.bot_id
      where b.user_id = ${userId} and r.queued_at >= ${from}::timestamptz
        and r.status <> 'skipped'`;
    return { runs: r?.n ?? 0, tokens: Number(r?.tokens ?? 0) };
  };
  const minutes = async (from: string) => {
    const [r] = await q<{ s: string | number | null }[]>`
      select coalesce(sum(extract(epoch from
        least(coalesce(stopped_at, ${at}::timestamptz), ${at}::timestamptz)
        - greatest(started_at, ${from}::timestamptz))), 0) as s
      from sandbox_use where user_id = ${userId}
        and coalesce(stopped_at, ${at}::timestamptz) > ${from}::timestamptz`;
    return Math.round(Number(r?.s ?? 0) / 60);
  };
  const [files] = await q<{ n: string | number }[]>`
    select coalesce(sum(f.size), 0) as n from bot_files f join bots b on b.id = f.bot_id
    where b.user_id = ${userId}`;
  return {
    limits: await limitsOf(q, userId),
    today: { ...(await runs(day)), sandboxMinutes: await minutes(day) },
    month: { ...(await runs(month)), sandboxMinutes: await minutes(month) },
    attachmentMb: Math.round((Number(files?.n ?? 0) / 1024 / 1024) * 10) / 10,
  };
}
