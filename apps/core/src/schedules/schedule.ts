// Timer schedules (addendum, "Timer schedule"): checking, due times and the
// schedule in words.

import { ServiceError, type TimerSchedule, type Weekday } from "../services.js";
import { addLocalDays, localToInstant } from "./time.js";

export const DAY_ORDER: readonly Weekday[] = [
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
];
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const LABEL_MAX = 60;
export const INSTRUCTION_MAX = 4000;

/** Checks a schedule; ServiceError bad_input naming `field` otherwise. Returns it normalised (times sorted). */
export function checkSchedule(
  value: unknown,
  field = "schedule",
): TimerSchedule {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ServiceError("bad_input", field);
  }
  const v = value as Record<string, unknown>;
  for (const k of Object.keys(v)) {
    if (k !== "times" && k !== "days")
      throw new ServiceError("bad_input", field);
  }
  const times = v["times"];
  if (!Array.isArray(times) || times.length < 1 || times.length > 24) {
    throw new ServiceError("bad_input", field);
  }
  for (const t of times) {
    if (typeof t !== "string" || !TIME.test(t))
      throw new ServiceError("bad_input", field);
  }
  if (new Set(times).size !== times.length)
    throw new ServiceError("bad_input", field);
  const days = v["days"] ?? null;
  if (days !== null) {
    if (!Array.isArray(days) || days.length < 1)
      throw new ServiceError("bad_input", field);
    for (const d of days) {
      if (!DAY_ORDER.includes(d as Weekday))
        throw new ServiceError("bad_input", field);
    }
    if (new Set(days).size !== days.length)
      throw new ServiceError("bad_input", field);
  }
  return {
    times: [...(times as string[])].sort(),
    days:
      days === null
        ? null
        : DAY_ORDER.filter((d) => (days as string[]).includes(d)),
  };
}

export function checkLabel(value: unknown, field = "label"): string {
  if (typeof value !== "string") throw new ServiceError("bad_input", field);
  const t = value.trim();
  if (t.length < 1 || t.length > LABEL_MAX)
    throw new ServiceError("bad_input", field);
  return t;
}

export function checkInstruction(
  value: unknown,
  field = "instruction",
): string {
  if (typeof value !== "string") throw new ServiceError("bad_input", field);
  if (value.trim().length < 1 || value.length > INSTRUCTION_MAX) {
    throw new ServiceError("bad_input", field);
  }
  return value;
}

/** Every due instant on one local date, in time order. */
function dueOnDate(
  schedule: TimerSchedule,
  date: { year: number; month: number; day: number; weekday: string },
  tz: string,
): Date[] {
  if (schedule.days && !schedule.days.includes(date.weekday as Weekday))
    return [];
  const out: Date[] = [];
  for (const t of schedule.times) {
    const [hh, mm] = t.split(":").map(Number) as [number, number];
    const at = localToInstant(date.year, date.month, date.day, hh, mm, tz);
    if (at) out.push(at);
  }
  return out.sort((a, b) => a.getTime() - b.getTime());
}

/**
 * The latest due time at or before `now` and strictly after `after`, or
 * undefined. Looks back at most eight days.
 */
export function latestDue(
  schedule: TimerSchedule,
  now: Date,
  after: Date,
  tz: string,
): Date | undefined {
  for (let back = 0; back <= 8; back++) {
    const date = addLocalDays(now, -back, tz);
    const times = dueOnDate(schedule, date, tz).reverse();
    for (const t of times) {
      if (t.getTime() <= now.getTime()) {
        return t.getTime() > after.getTime() ? t : undefined;
      }
    }
  }
  return undefined;
}

/**
 * How long after its set time a timer starts, below `spreadSeconds`. Taken
 * from its id, so it is the same every time and differs between timers.
 */
export function startDelayMs(timerId: string, spreadSeconds: number): number {
  if (spreadSeconds <= 0) return 0;
  return (parseInt(timerId.slice(0, 8), 16) % spreadSeconds) * 1000;
}

/** The next due time strictly after `now`, for display. */
export function nextDue(
  schedule: TimerSchedule,
  now: Date,
  tz: string,
): Date | undefined {
  for (let ahead = 0; ahead <= 8; ahead++) {
    const date = addLocalDays(now, ahead, tz);
    for (const t of dueOnDate(schedule, date, tz)) {
      if (t.getTime() > now.getTime()) return t;
    }
  }
  return undefined;
}

function list(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const DAY_WORD: Record<Weekday, string> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

/** "Every day at 00:00, 06:00, 12:00 and 18:00 (Asia/Bangkok)". */
export function scheduleText(schedule: TimerSchedule, tz: string): string {
  const when =
    schedule.days === null || schedule.days.length === 7
      ? "Every day"
      : `Every ${list(schedule.days.map((d) => DAY_WORD[d]))}`;
  return `${when} at ${list(schedule.times)} (${tz})`;
}
