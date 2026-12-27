// The date line of an approval card (Phase 5 addendum, "The approval card"):
// the proposed date in full in English with the weekday, a Thai line with
// the Thai weekday and month names and the Buddhist-era year, and how far it
// is from the message the proposal came from. A wrong reading of a Thai date
// phrase or of a Buddhist-era year is then visible on the card.
//
// Names come from the fixed tables below, never from the runtime's locale
// data, so the text is the same on every machine. Only the numeric parts of
// a time in the zone come from Intl (schedules/time.ts).

import { localParts, offsetMs } from "../schedules/time.js";
import type { DateLine } from "./proposal-types.js";

export const WEEKDAYS_EN = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export const MONTHS_EN = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export const WEEKDAYS_TH = [
  "วันอาทิตย์",
  "วันจันทร์",
  "วันอังคาร",
  "วันพุธ",
  "วันพฤหัสบดี",
  "วันศุกร์",
  "วันเสาร์",
] as const;

export const MONTHS_TH = [
  "มกราคม",
  "กุมภาพันธ์",
  "มีนาคม",
  "เมษายน",
  "พฤษภาคม",
  "มิถุนายน",
  "กรกฎาคม",
  "สิงหาคม",
  "กันยายน",
  "ตุลาคม",
  "พฤศจิกายน",
  "ธันวาคม",
] as const;

/** The Buddhist era is 543 years ahead of the Western year. */
export const BUDDHIST_ERA_OFFSET = 543;

/** A calendar day, without a zone. */
export interface Day {
  year: number;
  /** 1 to 12 */
  month: number;
  day: number;
}

/** A day and a wall-clock time in the platform zone. */
export interface LocalTime extends Day {
  hour: number;
  minute: number;
}

const two = (n: number) => String(n).padStart(2, "0");

/** `YYYY-MM-DD` as a day; undefined when it is not one. */
export function parseDay(s: unknown): Day | undefined {
  if (typeof s !== "string") return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return undefined;
  const d = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day));
  if (
    t.getUTCFullYear() !== d.year ||
    t.getUTCMonth() !== d.month - 1 ||
    t.getUTCDate() !== d.day
  )
    return undefined;
  return d;
}

export function dayText(d: Day): string {
  return `${d.year}-${two(d.month)}-${two(d.day)}`;
}

/** 0 for Sunday. */
export function weekdayOf(d: Day): number {
  return new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
}

/** Whole days from `a` to `b` (positive when `b` is later). */
export function daysBetween(a: Day, b: Day): number {
  const ms =
    Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day);
  return Math.round(ms / 86_400_000);
}

export function addDays(d: Day, n: number): Day {
  const t = new Date(Date.UTC(d.year, d.month - 1, d.day + n));
  return {
    year: t.getUTCFullYear(),
    month: t.getUTCMonth() + 1,
    day: t.getUTCDate(),
  };
}

/** The local day and time of an instant in `tz`. */
export function localTime(at: Date, tz: string): LocalTime {
  const p = localParts(at, tz);
  return {
    year: p.year,
    month: p.month,
    day: p.day,
    hour: p.hour,
    minute: p.minute,
  };
}

/** The day of an ISO time in `tz`, or of a `YYYY-MM-DD` date. */
export function dayOf(value: string, tz: string): Day | undefined {
  const asDay = parseDay(value);
  if (asDay) return asDay;
  const t = Date.parse(value);
  if (Number.isNaN(t)) return undefined;
  return localTime(new Date(t), tz);
}

// ---------------------------------------------------------------- English

/** "Saturday 21 November 2026" */
export function englishDay(d: Day): string {
  return `${WEEKDAYS_EN[weekdayOf(d)]} ${d.day} ${MONTHS_EN[d.month - 1]} ${d.year}`;
}

function hm(t: { hour: number; minute: number }): string {
  return `${two(t.hour)}:${two(t.minute)}`;
}

function sameDay(a: Day, b: Day): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

/** "Saturday 21 to Monday 23 November 2026" and its longer forms across months and years. */
function englishRange(a: Day, b: Day): string {
  const wa = WEEKDAYS_EN[weekdayOf(a)];
  const wb = WEEKDAYS_EN[weekdayOf(b)];
  if (a.year !== b.year) return `${englishDay(a)} to ${englishDay(b)}`;
  if (a.month !== b.month)
    return `${wa} ${a.day} ${MONTHS_EN[a.month - 1]} to ${wb} ${b.day} ${MONTHS_EN[b.month - 1]} ${b.year}`;
  return `${wa} ${a.day} to ${wb} ${b.day} ${MONTHS_EN[b.month - 1]} ${b.year}`;
}

// ---------------------------------------------------------------- Thai

/** "วันเสาร์ที่ 21 พฤศจิกายน พ.ศ. 2569" */
export function thaiDay(d: Day): string {
  return `${WEEKDAYS_TH[weekdayOf(d)]}ที่ ${d.day} ${MONTHS_TH[d.month - 1]} พ.ศ. ${d.year + BUDDHIST_ERA_OFFSET}`;
}

// ---------------------------------------------------------------- date lines

/** Where the proposal came from, for the relative line. */
export type Reference =
  | { kind: "message"; at: string }
  | { kind: "owner"; at: string }
  | { kind: "proposal"; at: string };

function relative(
  target: Day,
  ref: Reference,
  tz: string,
): {
  text: string;
  warning: boolean;
} {
  const from = dayOf(ref.at, tz);
  if (!from) return { text: "", warning: false };
  const n = daysBetween(from, target);
  const what =
    ref.kind === "message"
      ? "the message"
      : ref.kind === "owner"
        ? "your request"
        : "the proposal";
  const days = (k: number) => `${k} ${k === 1 ? "day" : "days"}`;
  const head =
    n === 0
      ? `the same day as ${what}`
      : n > 0
        ? `${days(n)} after ${what}`
        : `${days(-n)} before ${what}`;
  // The owner knows when they asked; the message's day is named.
  const tail = ref.kind === "owner" ? "" : ` (${englishDay(from)})`;
  return { text: head + tail, warning: n < 0 };
}

export type DateValue =
  | { kind: "timed"; start: string; end: string }
  | { kind: "all_day"; startDate: string; endDate: string }
  | { kind: "due_time"; due: string }
  | { kind: "due_date"; dueDate: string };

/** The English line alone, for the When and Due rows. */
export function whenText(v: DateValue, tz: string): string | null {
  return dateLine(v, tz, undefined)?.text ?? null;
}

/**
 * The date line for a proposed date. `ref` is the newest source message's
 * time, the owner's turn, or (for a handed task) the proposal's creation.
 */
export function dateLine(
  v: DateValue,
  tz: string,
  ref: Reference | undefined,
): DateLine | null {
  let text: string;
  let thai: string;
  let first: Day;
  switch (v.kind) {
    case "timed": {
      const s = Date.parse(v.start);
      const e = Date.parse(v.end);
      if (Number.isNaN(s) || Number.isNaN(e)) return null;
      const a = localTime(new Date(s), tz);
      const b = localTime(new Date(e), tz);
      first = a;
      if (sameDay(a, b)) {
        text = `${englishDay(a)}, ${hm(a)} to ${hm(b)} (${tz})`;
        thai = `${thaiDay(a)} เวลา ${hm(a)} ถึง ${hm(b)} น.`;
      } else {
        text = `${englishDay(a)}, ${hm(a)} to ${englishDay(b)}, ${hm(b)} (${tz})`;
        thai = `${thaiDay(a)} เวลา ${hm(a)} น. ถึง ${thaiDay(b)} เวลา ${hm(b)} น.`;
      }
      break;
    }
    case "all_day": {
      const a = parseDay(v.startDate);
      const b = parseDay(v.endDate) ?? a;
      if (!a || !b) return null;
      first = a;
      if (sameDay(a, b)) {
        text = `${englishDay(a)}, all day`;
        thai = `${thaiDay(a)} ทั้งวัน`;
      } else {
        text = `${englishRange(a, b)}, all day`;
        thai = `${thaiDay(a)} ถึง ${thaiDay(b)} ทั้งวัน`;
      }
      break;
    }
    case "due_time": {
      const t = Date.parse(v.due);
      if (Number.isNaN(t)) return null;
      const a = localTime(new Date(t), tz);
      first = a;
      text = `${englishDay(a)}, ${hm(a)} (${tz})`;
      thai = `${thaiDay(a)} เวลา ${hm(a)} น.`;
      break;
    }
    case "due_date": {
      const a = parseDay(v.dueDate);
      if (!a) return null;
      first = a;
      text = englishDay(a);
      thai = thaiDay(a);
      break;
    }
  }
  const rel = ref ? relative(first, ref, tz) : { text: "", warning: false };
  return { text, thai, relative: rel.text, warning: rel.warning };
}

/** The date value of event or task fields, or null when they hold none. */
export function dateValueOf(
  itemKind: "event" | "task",
  f: Readonly<Record<string, unknown>>,
): DateValue | null {
  const s = (k: string) =>
    typeof f[k] === "string" && f[k] !== "" ? (f[k] as string) : undefined;
  if (itemKind === "event") {
    if (f["allDay"] === true) {
      const startDate = s("startDate");
      if (!startDate) return null;
      return {
        kind: "all_day",
        startDate,
        endDate: s("endDate") ?? startDate,
      };
    }
    const start = s("start");
    const end = s("end");
    if (start && end) return { kind: "timed", start, end };
    return null;
  }
  const due = s("due");
  if (due) return { kind: "due_time", due };
  const dueDate = s("dueDate");
  if (dueDate) return { kind: "due_date", dueDate };
  return null;
}

/** An instant as ISO 8601 in `tz` with its offset, for example 2026-11-21T19:00:00+07:00. */
export function localIso(at: Date, tz: string): string {
  const p = localParts(at, tz);
  const off = Math.round(offsetMs(at, tz) / 60_000);
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${p.year}-${two(p.month)}-${two(p.day)}T${two(p.hour)}:${two(p.minute)}:${two(p.second)}${sign}${two(Math.floor(a / 60))}:${two(a % 60)}`;
}
