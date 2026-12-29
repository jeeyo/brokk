// Timers and triggers in the database: creating them with their coverage
// marks or scan position, editing, deleting, resuming, and reading them as
// views. Used by the owner's own edits (ScheduleService), by confirm.ts and by
// the schedule tools.

import { now } from "../clock.js";
import { chatNames } from "../requests/store.js";
import { iso, isoOrNull, json, num, type Q } from "../runs/sql.js";
import {
  ServiceError,
  type TimerSchedule,
  type TimerView,
  type TriggerFilter,
  type TriggerView,
} from "../services.js";
import { checkFilter, filterText } from "./filter.js";
import {
  checkInstruction,
  checkLabel,
  checkSchedule,
  scheduleText,
} from "./schedule.js";

export interface TimerValues {
  label: string;
  schedule: TimerSchedule;
  instruction: string;
  enabled: boolean;
}

export interface TriggerValues {
  label: string;
  integration: string;
  filter: TriggerFilter;
  instruction: string;
  collectSeconds: number;
  enabled: boolean;
}

export interface TimerRow {
  id: string;
  bot_id: string;
  label: string;
  schedule: TimerSchedule;
  instruction: string;
  enabled: boolean;
  paused_at: string | null;
  failure_streak: number;
  last_due_at: string | null;
  retry_at: string | null;
  retry_count: number;
  created_at: string;
  updated_at: string;
}

export interface TriggerRow {
  id: string;
  bot_id: string;
  label: string;
  integration: string;
  filter: TriggerFilter;
  instruction: string;
  collect_seconds: number;
  enabled: boolean;
  paused_at: string | null;
  failure_streak: number;
  scan_seq: string | number;
  created_at: string;
  updated_at: string;
}

function only(
  input: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new ServiceError("bad_input");
  const v = input as Record<string, unknown>;
  for (const k of Object.keys(v))
    if (!allowed.includes(k)) throw new ServiceError("bad_input", k);
  return v;
}

function bool(v: unknown, field: string): boolean {
  if (typeof v !== "boolean") throw new ServiceError("bad_input", field);
  return v;
}

export function checkCollectSeconds(
  v: unknown,
  field = "collectSeconds",
): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 3600) {
    throw new ServiceError("bad_input", field);
  }
  return v;
}

/** A full timer from a create body. */
export function timerValues(input: unknown): TimerValues {
  const v = only(input, ["label", "schedule", "instruction", "enabled"]);
  return {
    label: checkLabel(v["label"]),
    schedule: checkSchedule(v["schedule"]),
    instruction: checkInstruction(v["instruction"]),
    enabled: v["enabled"] === undefined ? true : bool(v["enabled"], "enabled"),
  };
}

/** The changed fields from an edit body. */
export function timerChanges(
  input: unknown,
  idField?: string,
): Partial<TimerValues> {
  const v = only(input, [
    "label",
    "schedule",
    "instruction",
    "enabled",
    ...(idField ? [idField] : []),
  ]);
  const out: Partial<TimerValues> = {};
  if (v["label"] !== undefined) out.label = checkLabel(v["label"]);
  if (v["schedule"] !== undefined) out.schedule = checkSchedule(v["schedule"]);
  if (v["instruction"] !== undefined)
    out.instruction = checkInstruction(v["instruction"]);
  if (v["enabled"] !== undefined) out.enabled = bool(v["enabled"], "enabled");
  return out;
}

export function triggerValues(
  input: unknown,
  defaultCollect: number,
): TriggerValues {
  const v = only(input, [
    "label",
    "integration",
    "filter",
    "instruction",
    "collectSeconds",
    "enabled",
  ]);
  if (typeof v["integration"] !== "string" || v["integration"] === "") {
    throw new ServiceError("bad_input", "integration");
  }
  return {
    label: checkLabel(v["label"]),
    integration: v["integration"],
    filter: checkFilter(v["filter"]),
    instruction: checkInstruction(v["instruction"]),
    collectSeconds:
      v["collectSeconds"] === undefined
        ? defaultCollect
        : checkCollectSeconds(v["collectSeconds"]),
    enabled: v["enabled"] === undefined ? true : bool(v["enabled"], "enabled"),
  };
}

export function triggerChanges(
  input: unknown,
  idField?: string,
): Partial<TriggerValues> {
  const v = only(input, [
    "label",
    "filter",
    "instruction",
    "collectSeconds",
    "enabled",
    ...(idField ? [idField] : []),
  ]);
  const out: Partial<TriggerValues> = {};
  if (v["label"] !== undefined) out.label = checkLabel(v["label"]);
  if (v["filter"] !== undefined) out.filter = checkFilter(v["filter"]);
  if (v["instruction"] !== undefined)
    out.instruction = checkInstruction(v["instruction"]);
  if (v["collectSeconds"] !== undefined)
    out.collectSeconds = checkCollectSeconds(v["collectSeconds"]);
  if (v["enabled"] !== undefined) out.enabled = bool(v["enabled"], "enabled");
  return out;
}

export async function highestSeq(
  q: Q,
  integration: string,
): Promise<{ seq: number; storedAt: string | null }> {
  const rows = await q<{ seq: string; stored_at: string }[]>`
    select seq, stored_at from events where integration = ${integration}
    order by seq desc limit 1`;
  return rows[0]
    ? { seq: num(rows[0].seq), storedAt: isoOrNull(rows[0].stored_at) }
    : { seq: 0, storedAt: null };
}

/** Integrations the bot holds `events` on. */
export async function eventIntegrations(
  q: Q,
  botId: string,
): Promise<string[]> {
  const rows = await q<{ integration: string }[]>`
    select integration from bot_integration_grants
    where bot_id = ${botId} and 'events' = any(capabilities) order by integration`;
  return rows.map((r) => r.integration);
}

/** One mark per integration: the current highest seq, boundary now. */
export async function createMarks(
  q: Q,
  timerId: string,
  integrations: readonly string[],
): Promise<void> {
  const at = iso(now());
  for (const integration of integrations) {
    const top = await highestSeq(q, integration);
    await q`
      insert into timer_marks (timer_id, integration, seq, boundary_at, updated_at)
      values (${timerId}, ${integration}, ${top.seq}, ${at}::timestamptz, ${at}::timestamptz)
      on conflict (timer_id, integration) do nothing`;
  }
}

export async function insertTimer(
  q: Q,
  botId: string,
  v: TimerValues,
): Promise<string> {
  const at = iso(now());
  const rows = await q<{ id: string }[]>`
    insert into timers (bot_id, label, schedule, instruction, enabled, created_at, updated_at)
    values (${botId}, ${v.label}, ${json(v.schedule)}::jsonb, ${v.instruction}, ${v.enabled},
            ${at}::timestamptz, ${at}::timestamptz)
    returning id`;
  const id = (rows[0] as { id: string }).id;
  await createMarks(q, id, await eventIntegrations(q, botId));
  return id;
}

export async function timerRow(
  q: Q,
  id: string,
  lock = false,
): Promise<TimerRow | undefined> {
  const rows = lock
    ? await q<TimerRow[]>`select * from timers where id = ${id} for update`
    : await q<TimerRow[]>`select * from timers where id = ${id}`;
  return rows[0];
}

export async function updateTimerRow(
  q: Q,
  id: string,
  c: Partial<TimerValues>,
): Promise<void> {
  const cur = await timerRow(q, id, true);
  if (!cur) throw new ServiceError("not_found");
  const next = { ...valuesOfTimer(cur), ...c };
  // A waiting retry belongs to the old times, or to before it was switched off.
  const dropRetry = c.schedule !== undefined || c.enabled !== undefined;
  await q`
    update timers set label = ${next.label}, schedule = ${json(next.schedule)}::jsonb,
      instruction = ${next.instruction}, enabled = ${next.enabled},
      retry_at = case when ${dropRetry} then null else retry_at end,
      updated_at = ${iso(now())}::timestamptz
    where id = ${id}`;
}

export function valuesOfTimer(r: TimerRow): TimerValues {
  return {
    label: r.label,
    schedule: r.schedule,
    instruction: r.instruction,
    enabled: r.enabled,
  };
}

export function valuesOfTrigger(r: TriggerRow): TriggerValues {
  return {
    label: r.label,
    integration: r.integration,
    filter: r.filter,
    instruction: r.instruction,
    collectSeconds: r.collect_seconds,
    enabled: r.enabled,
  };
}

/**
 * LINE has no triggers: brokk-line checks in only when asked (before a bot
 * reads LINE and before a timer run), so nothing would start a trigger on
 * time. BROKK_LINE_TRIGGERS=on brings them back for an always-connected
 * brokk-line (BROKK_LINE_MODE=live); the browser and database tests use it
 * to start runs from the LINE fake's messages.
 */
let lineTriggers = false;

export function setLineTriggers(on: boolean): void {
  lineTriggers = on;
}

/**
 * At start, with LINE triggers off: switches existing ones off, so the
 * bot's page does not show as on a trigger that never runs. Answers how
 * many it switched off.
 */
export async function switchOffLineTriggers(q: Q): Promise<number> {
  if (lineTriggers) return 0;
  const rows = await q`
    update triggers set enabled = false
    where integration = 'line' and enabled returning id`;
  return rows.length;
}

/** Whether triggers on `integration` are offered and run. */
export function triggersOn(integration: string): boolean {
  return integration !== "line" || lineTriggers;
}

/** The trigger's integration must be an event source the bot holds `events` on. */
export async function checkTriggerIntegration(
  q: Q,
  botId: string,
  integration: string,
): Promise<void> {
  if (!triggersOn(integration))
    throw new ServiceError("bad_input", "integration");
  if (!(await eventIntegrations(q, botId)).includes(integration)) {
    throw new ServiceError("bad_input", "integration");
  }
}

export async function insertTrigger(
  q: Q,
  botId: string,
  v: TriggerValues,
): Promise<string> {
  await checkTriggerIntegration(q, botId, v.integration);
  const at = iso(now());
  const top = await highestSeq(q, v.integration);
  const rows = await q<{ id: string }[]>`
    insert into triggers (bot_id, label, integration, filter, instruction, collect_seconds,
      enabled, scan_seq, created_at, updated_at)
    values (${botId}, ${v.label}, ${v.integration}, ${json(v.filter)}::jsonb, ${v.instruction},
      ${v.collectSeconds}, ${v.enabled}, ${top.seq}, ${at}::timestamptz, ${at}::timestamptz)
    returning id`;
  return (rows[0] as { id: string }).id;
}

export async function triggerRow(
  q: Q,
  id: string,
  lock = false,
): Promise<TriggerRow | undefined> {
  const rows = lock
    ? await q<TriggerRow[]>`select * from triggers where id = ${id} for update`
    : await q<TriggerRow[]>`select * from triggers where id = ${id}`;
  return rows[0];
}

export async function updateTriggerRow(
  q: Q,
  id: string,
  c: Partial<TriggerValues>,
): Promise<void> {
  const cur = await triggerRow(q, id, true);
  if (!cur) throw new ServiceError("not_found");
  const next = { ...valuesOfTrigger(cur), ...c };
  // Enabling a disabled trigger starts it at the current events, as a resume does.
  const enabling = !cur.enabled && next.enabled;
  const scan = enabling
    ? (await highestSeq(q, cur.integration)).seq
    : num(cur.scan_seq);
  await q`
    update triggers set label = ${next.label}, filter = ${json(next.filter)}::jsonb,
      instruction = ${next.instruction}, collect_seconds = ${next.collectSeconds},
      enabled = ${next.enabled}, scan_seq = ${scan}, updated_at = ${iso(now())}::timestamptz
    where id = ${id}`;
}

export async function resumeTimerRow(q: Q, id: string): Promise<void> {
  const rows = await q`
    update timers set paused_at = null, failure_streak = 0,
      retry_at = null, retry_count = 0, updated_at = ${iso(now())}::timestamptz
    where id = ${id} returning id`;
  if (rows.length === 0) throw new ServiceError("not_found");
}

export async function resumeTriggerRow(q: Q, id: string): Promise<void> {
  const cur = await triggerRow(q, id, true);
  if (!cur) throw new ServiceError("not_found");
  const top = await highestSeq(q, cur.integration);
  await q`
    update triggers set paused_at = null, failure_streak = 0, scan_seq = ${top.seq},
      updated_at = ${iso(now())}::timestamptz
    where id = ${id}`;
}

export function timerView(r: TimerRow, tz: string): TimerView {
  return {
    id: r.id,
    botId: r.bot_id,
    label: r.label,
    schedule: r.schedule,
    scheduleText: scheduleText(r.schedule, tz),
    instruction: r.instruction,
    enabled: r.enabled,
    pausedAt: isoOrNull(r.paused_at),
    failureStreak: r.failure_streak,
    lastDueAt: isoOrNull(r.last_due_at),
    createdAt: isoOrNull(r.created_at) as string,
    updatedAt: isoOrNull(r.updated_at) as string,
  };
}

export async function triggerViews(
  q: Q,
  rows: readonly TriggerRow[],
): Promise<TriggerView[]> {
  const ids = new Set<string>();
  for (const r of rows)
    for (const id of [
      ...(r.filter.chatIds ?? []),
      ...(r.filter.excludeChatIds ?? []),
    ])
      ids.add(id);
  const names = await chatNames(
    q,
    [...ids],
    [...new Set(rows.map((r) => r.bot_id))],
  );
  return rows.map((r) => {
    const own: Record<string, string | null> = {};
    for (const id of [
      ...(r.filter.chatIds ?? []),
      ...(r.filter.excludeChatIds ?? []),
    ])
      own[id] = names[id] ?? null;
    return {
      id: r.id,
      botId: r.bot_id,
      label: r.label,
      integration: r.integration,
      filter: r.filter,
      filterText: filterText(r.filter, own),
      chatNames: own,
      instruction: r.instruction,
      collectSeconds: r.collect_seconds,
      enabled: r.enabled,
      pausedAt: isoOrNull(r.paused_at),
      failureStreak: r.failure_streak,
      createdAt: isoOrNull(r.created_at) as string,
      updatedAt: isoOrNull(r.updated_at) as string,
    };
  });
}

export async function botTimers(q: Q, botId: string): Promise<TimerRow[]> {
  return q<
    TimerRow[]
  >`select * from timers where bot_id = ${botId} order by created_at`;
}

export async function botTriggers(q: Q, botId: string): Promise<TriggerRow[]> {
  return q<
    TriggerRow[]
  >`select * from triggers where bot_id = ${botId} order by created_at`;
}
