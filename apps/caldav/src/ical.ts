// Builds the iCalendar text brokk writes: a new VEVENT or VTODO from typed
// fields, and a change made to an item as read, line by line, so every
// property brokk does not manage (an alarm, a category) is kept.
//
// Text values are escaped as RFC 5545 3.3.11 says; lines are folded at 75
// octets without splitting a UTF-8 character and end with CRLF.
import { brokkUid } from "@brokk/integration-api";
import {
  addDays,
  isFixedOffset,
  offsetMinutes,
  pad,
  wallTime,
} from "./zone.js";

export const PRODID = "-//brokk//caldav//EN";
export const PROPOSAL_PROPERTY = "X-BROKK-PROPOSAL";
const CRLF = "\r\n";

export interface EventValues {
  title: string;
  allDay: boolean;
  /** Timed: instants (ISO 8601). */
  start?: string;
  end?: string;
  /** All day: first and last day, inclusive. */
  startDate?: string;
  endDate?: string;
  location?: string;
  notes?: string;
}

export interface TaskValues {
  title: string;
  due?: string;
  dueDate?: string;
  notes?: string;
  completed?: boolean;
}

export type EventDates =
  | { allDay: true; startDate: string; endDate: string }
  | { allDay: false; start: string; end: string };

export type TaskDue = { due: string } | { dueDate: string };

/** A change with every value already resolved against the item as read. */
export interface ResolvedChange {
  title?: string;
  /** "" removes the property. */
  location?: string;
  notes?: string;
  dates?: EventDates;
  due?: TaskDue;
  completed?: boolean;
}

// ---------------------------------------------------------------------------
// Values

export function escapeText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/** Folds one content line at 75 octets, never inside a UTF-8 character. */
export function foldLine(line: string): string {
  if (Buffer.byteLength(line, "utf8") <= 75) return line;
  const out: string[] = [];
  let current = "";
  let size = 0;
  let limit = 75;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf8");
    if (size + n > limit) {
      out.push(current);
      current = "";
      size = 0;
      limit = 74; // the continuation's leading space is the 75th octet
    }
    current += ch;
    size += n;
  }
  out.push(current);
  return out.join(`${CRLF} `);
}

/** Joins content lines into iCalendar text: folded, CRLF after every line. */
export function serialize(lines: readonly string[]): string {
  return lines.map((l) => foldLine(l) + CRLF).join("");
}

/** Undoes folding and splits into content lines (no empty trailing line). */
export function unfold(text: string): string[] {
  return text
    .replace(/\r\n[ \t]|\n[ \t]/g, "")
    .split(/\r\n|\n|\r/)
    .filter((l) => l !== "");
}

/** The property name of a content line, upper case. */
export function propertyName(line: string): string {
  const m = /^[^;:]*/.exec(line);
  return (m?.[0] ?? "").toUpperCase();
}

/** The value of a content line: everything after the first ":" outside a quoted parameter. */
export function propertyValue(line: string): string {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ":" && !quoted) return line.slice(i + 1);
  }
  return "";
}

export function formatUtc(instantMs: number): string {
  const d = new Date(Math.floor(instantMs / 1000) * 1000);
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function formatWall(instantMs: number, zone: string): string {
  const w = wallTime(instantMs, zone);
  return `${pad(w.year, 4)}${pad(w.month)}${pad(w.day)}T${pad(w.hour)}${pad(w.minute)}${pad(w.second)}`;
}

function formatDate(date: string): string {
  return date.replace(/-/g, "");
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

/** Whether times are written with TZID (a zone without daylight saving) or in UTC. */
export function usesTzid(zone: string, now: Date): boolean {
  return isFixedOffset(zone, now.getUTCFullYear());
}

/** One VTIMEZONE with a single STANDARD part at the zone's fixed offset. */
export function vtimezoneLines(zone: string, now: Date): string[] {
  const offset = formatOffset(offsetMinutes(now.getTime(), zone));
  return [
    "BEGIN:VTIMEZONE",
    `TZID:${zone}`,
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    `TZOFFSETFROM:${offset}`,
    `TZOFFSETTO:${offset}`,
    "END:STANDARD",
    "END:VTIMEZONE",
  ];
}

function dateTimeLine(
  name: string,
  iso: string,
  zone: string,
  tzid: boolean,
): string {
  const ms = Date.parse(iso);
  return tzid
    ? `${name};TZID=${zone}:${formatWall(ms, zone)}`
    : `${name}:${formatUtc(ms)}`;
}

function dateLine(name: string, date: string): string {
  return `${name};VALUE=DATE:${formatDate(date)}`;
}

function eventDateLines(d: EventDates, zone: string, tzid: boolean): string[] {
  if (d.allDay) {
    return [
      dateLine("DTSTART", d.startDate),
      dateLine("DTEND", addDays(d.endDate, 1)),
    ];
  }
  return [
    dateTimeLine("DTSTART", d.start, zone, tzid),
    dateTimeLine("DTEND", d.end, zone, tzid),
  ];
}

function dueLines(d: TaskDue, zone: string, tzid: boolean): string[] {
  return "due" in d
    ? [dateTimeLine("DUE", d.due, zone, tzid)]
    : [dateLine("DUE", d.dueDate)];
}

function statusLines(completed: boolean, now: Date): string[] {
  return completed
    ? ["STATUS:COMPLETED", `COMPLETED:${formatUtc(now.getTime())}`]
    : ["STATUS:NEEDS-ACTION"];
}

function optionalText(name: string, value: string | undefined): string[] {
  return value === undefined || value === ""
    ? []
    : [`${name}:${escapeText(value)}`];
}

function needsTimezone(lines: readonly string[], zone: string): boolean {
  return lines.some((l) => l.includes(`;TZID=${zone}:`));
}

function wrap(
  component: "VEVENT" | "VTODO",
  body: string[],
  zone: string,
  now: Date,
): string {
  return serialize([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    `PRODID:${PRODID}`,
    "CALSCALE:GREGORIAN",
    ...(needsTimezone(body, zone) ? vtimezoneLines(zone, now) : []),
    `BEGIN:${component}`,
    ...body,
    `END:${component}`,
    "END:VCALENDAR",
  ]);
}

// ---------------------------------------------------------------------------
// New items

function header(proposalId: string, now: Date): string[] {
  return [
    `UID:${brokkUid(proposalId)}`,
    `DTSTAMP:${formatUtc(now.getTime())}`,
    "SEQUENCE:0",
    `${PROPOSAL_PROPERTY}:${proposalId}`,
  ];
}

export function eventDates(v: EventValues): EventDates {
  if (v.allDay) {
    const startDate = v.startDate ?? "";
    return { allDay: true, startDate, endDate: v.endDate ?? startDate };
  }
  return { allDay: false, start: v.start ?? "", end: v.end ?? "" };
}

export function buildEvent(
  proposalId: string,
  v: EventValues,
  zone: string,
  now: Date,
): string {
  const tzid = usesTzid(zone, now);
  return wrap(
    "VEVENT",
    [
      ...header(proposalId, now),
      `SUMMARY:${escapeText(v.title)}`,
      ...eventDateLines(eventDates(v), zone, tzid),
      ...optionalText("LOCATION", v.location),
      ...optionalText("DESCRIPTION", v.notes),
    ],
    zone,
    now,
  );
}

export function buildTask(
  proposalId: string,
  v: TaskValues,
  zone: string,
  now: Date,
): string {
  const tzid = usesTzid(zone, now);
  const due: TaskDue | undefined =
    v.due !== undefined
      ? { due: v.due }
      : v.dueDate !== undefined
        ? { dueDate: v.dueDate }
        : undefined;
  return wrap(
    "VTODO",
    [
      ...header(proposalId, now),
      `SUMMARY:${escapeText(v.title)}`,
      ...(due ? dueLines(due, zone, tzid) : []),
      ...optionalText("DESCRIPTION", v.notes),
      ...statusLines(v.completed ?? false, now),
    ],
    zone,
    now,
  );
}

// ---------------------------------------------------------------------------
// Changes

interface Span {
  begin: number;
  end: number;
}

/** The first VEVENT or VTODO directly in the VCALENDAR without RECURRENCE-ID. */
export function findMaster(
  lines: readonly string[],
  component: "VEVENT" | "VTODO",
): Span | null {
  let depth = 0;
  let open: number | null = null;
  let isException = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const name = propertyName(line);
    if (name === "BEGIN") {
      depth++;
      if (
        depth === 2 &&
        propertyValue(line).trim().toUpperCase() === component
      ) {
        open = i;
        isException = false;
      }
    } else if (name === "END") {
      if (depth === 2 && open !== null) {
        if (!isException) return { begin: open, end: i };
        open = null;
      }
      depth--;
    } else if (depth === 2 && open !== null && name === "RECURRENCE-ID") {
      isException = true;
    }
  }
  return null;
}

/**
 * Applies a resolved change to an item's text. Only the managed properties
 * the change sets are replaced; SEQUENCE goes up by one and DTSTAMP is
 * renewed. Every other line is kept. Throws when the item has no master
 * component of that kind.
 */
export function applyChange(
  text: string,
  kind: "event" | "task",
  change: ResolvedChange,
  zone: string,
  now: Date,
): string {
  const component = kind === "event" ? "VEVENT" : "VTODO";
  const lines = unfold(text);
  const master = findMaster(lines, component);
  if (!master) throw new Error("no_master_component");
  const tzid = usesTzid(zone, now);

  const replace = new Set<string>(["SEQUENCE", "DTSTAMP"]);
  const added: string[] = [`DTSTAMP:${formatUtc(now.getTime())}`];
  if (change.title !== undefined) {
    replace.add("SUMMARY");
    added.push(`SUMMARY:${escapeText(change.title)}`);
  }
  if (change.location !== undefined) {
    replace.add("LOCATION");
    added.push(...optionalText("LOCATION", change.location));
  }
  if (change.notes !== undefined) {
    replace.add("DESCRIPTION");
    added.push(...optionalText("DESCRIPTION", change.notes));
  }
  if (change.dates !== undefined) {
    for (const n of ["DTSTART", "DTEND", "DURATION"]) replace.add(n);
    added.push(...eventDateLines(change.dates, zone, tzid));
  }
  if (change.due !== undefined) {
    replace.add("DUE");
    replace.add("DURATION");
    added.push(...dueLines(change.due, zone, tzid));
  }
  if (change.completed !== undefined) {
    replace.add("STATUS");
    replace.add("COMPLETED");
    added.push(...statusLines(change.completed, now));
  }

  // The master's own property lines are those at depth 2 between its BEGIN
  // and END; nested components (VALARM) are kept whole.
  const props: string[] = [];
  const nested: string[] = [];
  let sequence = 0;
  let depth = 0;
  for (let i = master.begin + 1; i < master.end; i++) {
    const line = lines[i] ?? "";
    const name = propertyName(line);
    if (name === "BEGIN") depth++;
    if (depth > 0) {
      nested.push(line);
      if (name === "END") depth--;
      continue;
    }
    if (name === "SEQUENCE") {
      const n = Number.parseInt(propertyValue(line).trim(), 10);
      if (Number.isSafeInteger(n) && n >= 0) sequence = n;
    }
    if (!replace.has(name)) props.push(line);
  }
  const body = [...props, `SEQUENCE:${sequence + 1}`, ...added, ...nested];

  let out = [
    ...lines.slice(0, master.begin + 1),
    ...body,
    ...lines.slice(master.end),
  ];
  if (needsTimezone(added, zone) && !hasTimezone(out, zone)) {
    // After the VCALENDAR's own properties, before its first component.
    const at = out.findIndex((l, i) => i > 0 && propertyName(l) === "BEGIN");
    out = [...out.slice(0, at), ...vtimezoneLines(zone, now), ...out.slice(at)];
  }
  return serialize(out);
}

function hasTimezone(lines: readonly string[], zone: string): boolean {
  let inTz = false;
  for (const l of lines) {
    const name = propertyName(l);
    if (name === "BEGIN" && propertyValue(l).trim() === "VTIMEZONE")
      inTz = true;
    else if (name === "END" && propertyValue(l).trim() === "VTIMEZONE")
      inTz = false;
    else if (inTz && name === "TZID" && propertyValue(l).trim() === zone)
      return true;
  }
  return false;
}
