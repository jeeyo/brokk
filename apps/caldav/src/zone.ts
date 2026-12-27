// Wall-clock time in a named time zone, from Node's own Intl data, so the
// result does not depend on the machine's time zone.

export interface WallTime {
  year: number;
  month: number; // 1 to 12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, f);
  }
  return f;
}

/** True when Intl knows the zone name (IANA, or UTC). */
export function isValidZone(zone: string): boolean {
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock time of an instant in `zone`. */
export function wallTime(instantMs: number, zone: string): WallTime {
  const parts: Record<string, number> = {};
  for (const p of formatter(zone).formatToParts(new Date(instantMs))) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    year: parts["year"] ?? 1970,
    month: parts["month"] ?? 1,
    day: parts["day"] ?? 1,
    hour: (parts["hour"] ?? 0) % 24,
    minute: parts["minute"] ?? 0,
    second: parts["second"] ?? 0,
  };
}

function wallAsUtc(w: WallTime): number {
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
}

/** The zone's offset from UTC at an instant, in minutes (east positive). */
export function offsetMinutes(instantMs: number, zone: string): number {
  const whole = Math.floor(instantMs / 1000) * 1000;
  return Math.round((wallAsUtc(wallTime(whole, zone)) - whole) / 60_000);
}

/** The instant of a wall-clock time in `zone` (the earlier one in a repeated hour). */
export function wallToInstant(w: WallTime, zone: string): number {
  const asUtc = wallAsUtc(w);
  let guess = asUtc - offsetMinutes(asUtc, zone) * 60_000;
  guess = asUtc - offsetMinutes(guess, zone) * 60_000;
  return guess;
}

/** True when the zone keeps one offset over the given year and the next. */
export function isFixedOffset(zone: string, year: number): boolean {
  const first = offsetMinutes(Date.UTC(year, 0, 1), zone);
  for (let y = year; y <= year + 1; y++) {
    for (let m = 0; m < 12; m++) {
      if (offsetMinutes(Date.UTC(y, m, 15), zone) !== first) return false;
    }
  }
  return true;
}

/** `YYYY-MM-DD` plus `days`. */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** 00:00 of `date` in `zone`, as an instant. */
export function dayStart(date: string, zone: string): number {
  const [year, month, day] = date.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  return wallToInstant(
    { year, month, day, hour: 0, minute: 0, second: 0 },
    zone,
  );
}

/** The day (`YYYY-MM-DD`) of an instant in `zone`. */
export function dayOf(instantMs: number, zone: string): string {
  const w = wallTime(instantMs, zone);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}`;
}

/** Whole days from `a` to `b` (both `YYYY-MM-DD`). */
export function daysBetween(a: string, b: string): number {
  return Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000,
  );
}

export function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}
