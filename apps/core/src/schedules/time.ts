// Wall-clock helpers in the platform time zone (BROKK_TIME_ZONE).

export const WEEKDAYS = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;
export type WeekdayName = (typeof WEEKDAYS)[number];

export interface LocalParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: WeekdayName;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(tz, f);
  }
  return f;
}

export function localParts(at: Date, tz: string): LocalParts {
  const parts: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(at)) parts[p.type] = p.value;
  return {
    year: Number(parts["year"]),
    month: Number(parts["month"]),
    day: Number(parts["day"]),
    hour: Number(parts["hour"]) % 24,
    minute: Number(parts["minute"]),
    second: Number(parts["second"]),
    weekday: (parts["weekday"] ?? "Sun")
      .toLowerCase()
      .slice(0, 3) as WeekdayName,
  };
}

/** Milliseconds the zone is ahead of UTC at `at`. */
export function offsetMs(at: Date, tz: string): number {
  const p = localParts(at, tz);
  const asUtc = Date.UTC(
    p.year,
    p.month - 1,
    p.day,
    p.hour,
    p.minute,
    p.second,
  );
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant at local `y-m-d hh:mm` in `tz`. Undefined when that local time
 * does not exist (a daylight-saving gap); the earlier one when it happens
 * twice.
 */
export function localToInstant(
  y: number,
  m: number,
  d: number,
  hh: number,
  mm: number,
  tz: string,
): Date | undefined {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const candidates = new Set<number>();
  for (const probe of [guess - 864e5 / 2, guess, guess + 864e5 / 2]) {
    candidates.add(guess - offsetMs(new Date(probe), tz));
  }
  const matching = [...candidates]
    .filter((t) => {
      const p = localParts(new Date(t), tz);
      return (
        p.year === y &&
        p.month === m &&
        p.day === d &&
        p.hour === hh &&
        p.minute === mm
      );
    })
    .sort((a, b) => a - b);
  return matching.length ? new Date(matching[0] as number) : undefined;
}

const pad = (n: number) => String(n).padStart(2, "0");
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const DAY_NAMES: Record<WeekdayName, string> = {
  sun: "Sun",
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
};
const FULL_DAY: Record<WeekdayName, string> = {
  sun: "Sunday",
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
};

/** "06:01". */
export function hhmm(at: Date, tz: string): string {
  const p = localParts(at, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** "17 Nov 18:00". */
export function dayMonthTime(at: Date, tz: string): string {
  const p = localParts(at, tz);
  return `${p.day} ${MONTHS[p.month - 1]} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** "2026-11-18 06:01 (Wed)": the quoted-data time form. */
export function quotedTime(at: Date, tz: string): string {
  const p = localParts(at, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} (${DAY_NAMES[p.weekday]})`;
}

/** "Wednesday 18 November 2026, 06:01 (Asia/Bangkok)": the prompt header. */
export function fullDateTime(at: Date, tz: string): string {
  const p = localParts(at, tz);
  const month = new Intl.DateTimeFormat("en-GB", {
    month: "long",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(2000, p.month - 1, 1)));
  return `${FULL_DAY[p.weekday]} ${p.day} ${month} ${p.year}, ${pad(p.hour)}:${pad(p.minute)} (${tz})`;
}

export function sameLocalDay(a: Date, b: Date, tz: string): boolean {
  const x = localParts(a, tz);
  const y = localParts(b, tz);
  return x.year === y.year && x.month === y.month && x.day === y.day;
}

/** The local calendar date `days` after the local date of `at`. */
export function addLocalDays(
  at: Date,
  days: number,
  tz: string,
): { year: number; month: number; day: number; weekday: WeekdayName } {
  const p = localParts(at, tz);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: WEEKDAYS[d.getUTCDay()] as WeekdayName,
  };
}

/** Text of an ISO time with the zone's offset, for example 2026-11-18T06:04:12+07:00. */
export function isoWithOffset(at: Date, tz: string): string {
  const p = localParts(at, tz);
  const off = offsetMs(at, tz) / 60000;
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
