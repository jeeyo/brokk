// Watches in the database (Phase 13): checking, creating, editing, resuming,
// and reading them as views. Used by the owner's own edits, by confirm.ts and
// by the watch tools.

import {
  WATCH_SENSITIVITIES,
  type WatchOutcome,
  type WatchSensitivity,
  type WatchSource,
} from "@brokk/db";
import { now } from "../clock.js";
import { chatNames } from "../requests/store.js";
import { iso, isoOrNull, json, num, type Q } from "../runs/sql.js";
import { checkInstruction, checkLabel } from "../schedules/schedule.js";
import { highestSeq } from "../schedules/store.js";
import { ServiceError, type WatchView } from "../services.js";
import { watchAccess, type WatchAccess } from "./access.js";
import {
  capabilityFor,
  checkHours,
  checkSource,
  sourceText,
  timingText,
  type WatchHours,
} from "./source.js";
import { EVERY_MINUTES_MAX, watchTimings, type WatchTiming } from "./timing.js";

export const CHOICES_MAX = 5;
export const CHOICE_MAX_CHARS = 60;
export const OWNER_NAMES_MAX = 10;
export const OWNER_NAME_MAX_CHARS = 40;
/** A longer name of the owner's would not fit in a choice. */
const NAME_IN_CHOICE_MAX = 30;
export const WAKES_DEFAULT = 6;
export const WAKES_MAX = 50;

/** From this probability on, an item is a yes. Below UNSURE_FROM it is a no. */
export const THRESHOLD: Readonly<Record<WatchSensitivity, number>> = {
  high: 0.25,
  normal: 0.5,
  low: 0.75,
};
export const UNSURE_FROM = 0.25;

/** What a choice calls the owner: their name, as the messages do. */
export function nameInChoices(ownerName: string): string {
  return ownerName.length <= NAME_IN_CHOICE_MAX ? ownerName : "the owner";
}

export interface WatchValues {
  label: string;
  source: WatchSource;
  choices: string[];
  ownerNames: string[];
  sensitivity: WatchSensitivity;
  instruction: string;
  everyMinutes: number;
  hours: WatchHours | null;
  maxWakesPerDay: number;
  enabled: boolean;
}

export interface WatchRow {
  id: string;
  bot_id: string;
  label: string;
  source: WatchSource;
  choices: string[];
  owner_names: string[];
  sensitivity: WatchSensitivity;
  instruction: string;
  every_minutes: number;
  hours: WatchHours | null;
  max_wakes_per_day: number;
  enabled: boolean;
  paused_at: string | null;
  failure_streak: number;
  scan_seq: string | number;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

const FIELDS = [
  "label",
  "source",
  "choices",
  "ownerNames",
  "sensitivity",
  "instruction",
  "everyMinutes",
  "hours",
  "maxWakesPerDay",
  "enabled",
] as const;

function access(): WatchAccess {
  const a = watchAccess();
  if (!a) throw new ServiceError("bad_input", "watches_off");
  return a;
}

function whole(v: unknown, field: string, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max)
    throw new ServiceError("bad_input", field);
  return v;
}

function oneOf<T extends string>(
  v: unknown,
  field: string,
  values: readonly T[],
): T {
  if (!values.includes(v as T)) throw new ServiceError("bad_input", field);
  return v as T;
}

function checkNames(
  v: unknown,
  field: string,
  o: { min: number; max: number; chars: number },
): string[] {
  if (!Array.isArray(v) || v.length < o.min || v.length > o.max)
    throw new ServiceError("bad_input", field);
  const names = v.map((x) => {
    const text = typeof x === "string" ? x.trim() : "";
    if (text === "" || text.length > o.chars)
      throw new ServiceError("bad_input", field);
    return text;
  });
  return [...new Set(names)];
}

/** The changed fields of an edit, each checked on its own. */
export function watchChanges(
  input: unknown,
  tz: string,
  idField?: string,
): Partial<WatchValues> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ServiceError("bad_input");
  const v = input as Record<string, unknown>;
  for (const k of Object.keys(v))
    if (k !== idField && !(FIELDS as readonly string[]).includes(k))
      throw new ServiceError("bad_input", k);
  const out: Partial<WatchValues> = {};
  if (v["label"] !== undefined) out.label = checkLabel(v["label"]);
  if (v["source"] !== undefined) {
    const a = access();
    out.source = checkSource(
      v["source"],
      (n) => (a.names().includes(n) ? a.declaration(n) : undefined),
      now(),
      tz,
    );
  }
  if (v["choices"] !== undefined)
    out.choices = checkNames(v["choices"], "choices", {
      min: 1,
      max: CHOICES_MAX,
      chars: CHOICE_MAX_CHARS,
    });
  if (v["ownerNames"] !== undefined)
    out.ownerNames = checkNames(v["ownerNames"], "ownerNames", {
      min: 0,
      max: OWNER_NAMES_MAX,
      chars: OWNER_NAME_MAX_CHARS,
    });
  if (v["sensitivity"] !== undefined)
    out.sensitivity = oneOf(
      v["sensitivity"],
      "sensitivity",
      WATCH_SENSITIVITIES,
    );
  if (v["instruction"] !== undefined)
    out.instruction = checkInstruction(v["instruction"]);
  if (v["everyMinutes"] !== undefined)
    out.everyMinutes = whole(
      v["everyMinutes"],
      "everyMinutes",
      EVERY_MINUTES_MAX,
    );
  if (v["hours"] !== undefined) out.hours = checkHours(v["hours"]);
  if (v["maxWakesPerDay"] !== undefined)
    out.maxWakesPerDay = whole(
      v["maxWakesPerDay"],
      "maxWakesPerDay",
      WAKES_MAX,
    );
  if (v["enabled"] !== undefined) {
    if (typeof v["enabled"] !== "boolean")
      throw new ServiceError("bad_input", "enabled");
    out.enabled = v["enabled"];
  }
  return out;
}

/** A full watch from a create body. What is left out takes the integration's timing (`watchTimings`) and the defaults. */
export function watchValues(
  input: unknown,
  tz: string,
  timings: (integration: string) => WatchTiming,
): WatchValues {
  const c = watchChanges(input, tz);
  for (const k of ["label", "source", "choices", "instruction"] as const)
    if (c[k] === undefined) throw new ServiceError("bad_input", k);
  const source = c.source as WatchSource;
  const timing = timings(source.integration);
  return {
    label: c.label as string,
    source,
    choices: c.choices as string[],
    ownerNames: c.ownerNames ?? [],
    sensitivity: c.sensitivity ?? "normal",
    instruction: c.instruction as string,
    everyMinutes: Math.max(
      c.everyMinutes ?? timing.everyMinutes,
      timing.fewestMinutes,
    ),
    hours: c.hours === undefined ? timing.hours : c.hours,
    maxWakesPerDay: c.maxWakesPerDay ?? WAKES_DEFAULT,
    enabled: c.enabled ?? true,
  };
}

export function valuesOfWatch(r: WatchRow): WatchValues {
  return {
    label: r.label,
    source: r.source,
    choices: r.choices,
    ownerNames: r.owner_names,
    sensitivity: r.sensitivity,
    instruction: r.instruction,
    everyMinutes: r.every_minutes,
    hours: r.hours,
    maxWakesPerDay: r.max_wakes_per_day,
    enabled: r.enabled,
  };
}

/** Whether the bot holds what the source needs. */
export async function mayWatch(
  q: Q,
  botId: string,
  source: WatchSource,
): Promise<boolean> {
  const rows = await q`
    select 1 from bot_integration_grants
    where bot_id = ${botId} and integration = ${source.integration}
      and ${capabilityFor(source)} = any(capabilities)`;
  return rows.length > 0;
}

async function startSeq(q: Q, source: WatchSource): Promise<number> {
  return source.kind === "events"
    ? (await highestSeq(q, source.integration)).seq
    : 0;
}

/** The caller has checked `mayWatch`. A new watch looks at what comes after it. */
export async function insertWatch(
  q: Q,
  botId: string,
  v: WatchValues,
): Promise<string> {
  const at = iso(now());
  const rows = await q<{ id: string }[]>`
    insert into watches (bot_id, label, source, choices, owner_names, sensitivity, instruction,
      every_minutes, hours, max_wakes_per_day, enabled, scan_seq, created_at, updated_at)
    values (${botId}, ${v.label}, ${json(v.source)}::jsonb, ${json(v.choices)}::jsonb,
      ${json(v.ownerNames)}::jsonb, ${v.sensitivity}, ${v.instruction}, ${v.everyMinutes},
      ${v.hours === null ? null : json(v.hours)}::jsonb, ${v.maxWakesPerDay}, ${v.enabled},
      ${await startSeq(q, v.source)}, ${at}::timestamptz, ${at}::timestamptz)
    returning id`;
  return (rows[0] as { id: string }).id;
}

export async function watchRow(
  q: Q,
  id: string,
  lock = false,
): Promise<WatchRow | undefined> {
  const rows = lock
    ? await q<WatchRow[]>`select * from watches where id = ${id} for update`
    : await q<WatchRow[]>`select * from watches where id = ${id}`;
  return rows[0];
}

/** Forgets what the watch has seen, so it starts at what comes next. */
async function startAgain(q: Q, id: string, source: WatchSource) {
  await q`delete from watch_items where watch_id = ${id}`;
  await q`
    update watches set scan_seq = ${await startSeq(q, source)}, last_checked_at = null
    where id = ${id}`;
}

export async function updateWatchRow(
  q: Q,
  id: string,
  c: Partial<WatchValues>,
): Promise<void> {
  const cur = await watchRow(q, id, true);
  if (!cur) throw new ServiceError("not_found");
  const v = { ...valuesOfWatch(cur), ...c };
  if (c.source && !(await mayWatch(q, cur.bot_id, c.source)))
    throw new ServiceError("bad_input", "source.integration");
  // One from before choices (migration 0022) stays off until it has some.
  if (v.enabled && v.choices.length === 0)
    throw new ServiceError("bad_input", "choices");
  const { fewestMinutes } = (await watchTimings(q))(v.source.integration);
  const every = Math.max(v.everyMinutes, fewestMinutes);
  await q`
    update watches set label = ${v.label}, source = ${json(v.source)}::jsonb,
      choices = ${json(v.choices)}::jsonb, owner_names = ${json(v.ownerNames)}::jsonb,
      sensitivity = ${v.sensitivity}, instruction = ${v.instruction},
      every_minutes = ${every}, hours = ${v.hours === null ? null : json(v.hours)}::jsonb,
      max_wakes_per_day = ${v.maxWakesPerDay}, enabled = ${v.enabled},
      updated_at = ${iso(now())}::timestamptz
    where id = ${id}`;
  if (c.source || (!cur.enabled && v.enabled))
    await startAgain(q, id, v.source);
}

export async function resumeWatchRow(q: Q, id: string): Promise<void> {
  const cur = await watchRow(q, id, true);
  if (!cur) throw new ServiceError("not_found");
  await q`
    update watches set paused_at = null, failure_streak = 0,
      updated_at = ${iso(now())}::timestamptz
    where id = ${id}`;
  await startAgain(q, id, cur.source);
}

export async function botWatches(q: Q, botId: string): Promise<WatchRow[]> {
  return q<WatchRow[]>`
    select * from watches where bot_id = ${botId} order by created_at`;
}

/** Runs the watch started since the platform's midnight. */
export async function wakesToday(
  q: Q,
  watchId: string,
  tz: string,
): Promise<number> {
  const at = iso(now());
  const rows = await q<{ n: number }[]>`
    select count(*)::int as n from runs
    where watch_id = ${watchId} and status <> 'skipped'
      and queued_at >= date_trunc('day', ${at}::timestamptz at time zone ${tz}) at time zone ${tz}`;
  return rows[0]?.n ?? 0;
}

/** An integration's name for the owner. */
export function integrationTitle(name: string): string {
  return watchAccess()?.declaration(name)?.title ?? name;
}

export async function watchViews(
  q: Q,
  rows: readonly WatchRow[],
  tz: string,
): Promise<WatchView[]> {
  const idsOf = (s: WatchSource) =>
    s.kind === "events"
      ? [...(s.filter.chatIds ?? []), ...(s.filter.excludeChatIds ?? [])]
      : [];
  const names = await chatNames(
    q,
    [...new Set(rows.flatMap((r) => idsOf(r.source)))],
    [...new Set(rows.map((r) => r.bot_id))],
  );
  return Promise.all(
    rows.map(async (r) => {
      const last = await q<
        {
          outcome: WatchOutcome;
          probability: number | null;
          judged_at: string;
        }[]
      >`
        select outcome, probability, judged_at from watch_items
        where watch_id = ${r.id} and outcome <> 'baseline'
        order by judged_at desc, id desc limit 1`;
      return {
        id: r.id,
        botId: r.bot_id,
        ...valuesOfWatch(r),
        sourceText: sourceText(
          r.source,
          integrationTitle(r.source.integration),
          names,
        ),
        timingText: timingText(r.every_minutes, r.hours),
        wakesToday: await wakesToday(q, r.id, tz),
        lastCheckedAt: isoOrNull(r.last_checked_at),
        lastJudged: last[0]
          ? {
              outcome: last[0].outcome,
              probability:
                last[0].probability === null ? null : num(last[0].probability),
              at: isoOrNull(last[0].judged_at) as string,
            }
          : null,
        pausedAt: isoOrNull(r.paused_at),
        failureStreak: r.failure_streak,
        createdAt: isoOrNull(r.created_at) as string,
        updatedAt: isoOrNull(r.updated_at) as string,
      };
    }),
  );
}
