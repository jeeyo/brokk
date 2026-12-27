// Reads an item's iCalendar text with ical.js into typed fields, expands
// recurring events into their instances, and compares proposed fields with
// an item for "already applied".
import ICAL from "ical.js";
import {
  LIST_NOTES_MAX,
  type CaldavItem,
  type CaldavItemKind,
} from "@brokk/integration-api";
import { PROPOSAL_PROPERTY } from "./ical.js";
import {
  addDays,
  dayOf,
  dayStart,
  isValidZone,
  pad,
  wallToInstant,
} from "./zone.js";

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;
type Property = InstanceType<typeof ICAL.Property>;

export interface ItemContext {
  itemRef: string;
  collection: string;
  version: string | null;
  /** BROKK_TIME_ZONE: for floating times and unknown zones. */
  zone: string;
}

/** One parsed item: its master component's fields and UID. */
export interface ParsedItem {
  item: CaldavItem;
  uid: string | null;
}

/** An event instance in a window, as start and end instants (ms). */
interface Instance {
  startMs: number;
  endMs: number;
  allDay: boolean;
  startDate: string | null;
  endDate: string | null;
  component: Component;
}

const DAY_MS = 86_400_000;
const MAX_ITERATIONS = 10_000;

function parseCalendar(text: string): Component | null {
  try {
    const root = new ICAL.Component(ICAL.parse(text) as unknown[]);
    return root.name === "vcalendar" ? root : null;
  } catch {
    return null;
  }
}

function masterOf(root: Component): {
  component: Component;
  kind: CaldavItemKind;
} | null {
  for (const [name, kind] of [
    ["vevent", "event"],
    ["vtodo", "task"],
  ] as const) {
    const master = root
      .getAllSubcomponents(name)
      .find((c) => !c.hasProperty("recurrence-id"));
    if (master) return { component: master, kind };
  }
  return null;
}

function text(c: Component, name: string): string | null {
  const v = c.getFirstPropertyValue(name);
  if (typeof v !== "string") return null;
  return v === "" ? null : v;
}

function tzidOf(p: Property | null): string | null {
  const v = p?.getFirstParameter("tzid");
  return typeof v === "string" && v !== "" ? v : null;
}

function dateOfTime(t: Time): string {
  return `${pad(t.year, 4)}-${pad(t.month)}-${pad(t.day)}`;
}

/**
 * The instant of a date-time: UTC as is; a known IANA TZID through Intl; a
 * TZID defined by a VTIMEZONE through ical.js; floating or unknown in
 * `zone`.
 */
export function instantOf(t: Time, tzid: string | null, zone: string): number {
  const wall = {
    year: t.year,
    month: t.month,
    day: t.day,
    hour: t.hour,
    minute: t.minute,
    second: t.second,
  };
  if (t.zone === ICAL.Timezone.utcTimezone) {
    return Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  }
  if (tzid && isValidZone(tzid)) return wallToInstant(wall, tzid);
  if (tzid && t.zone && t.zone !== ICAL.Timezone.localTimezone) {
    return t.toUnixTime() * 1000;
  }
  return wallToInstant(wall, zone);
}

function timeProp(c: Component, name: string): Time | null {
  const v = c.getFirstPropertyValue(name);
  return v instanceof ICAL.Time ? v : null;
}

function cut(value: string | null, max: number | undefined): string | null {
  if (value === null || max === undefined || value.length <= max) return value;
  return value.slice(0, max);
}

/** The start and end of an event component (not expanded). */
function eventSpan(c: Component, zone: string): Instance | null {
  const start = timeProp(c, "dtstart");
  if (!start) return null;
  const startTz = tzidOf(c.getFirstProperty("dtstart"));
  const endTime = timeProp(c, "dtend");
  const duration = c.getFirstPropertyValue("duration");
  if (start.isDate) {
    const startDate = dateOfTime(start);
    let endExclusive: string;
    if (endTime) endExclusive = dateOfTime(endTime);
    else if (duration instanceof ICAL.Duration) {
      endExclusive = addDays(
        startDate,
        Math.max(1, Math.round(duration.toSeconds() / 86_400)),
      );
    } else endExclusive = addDays(startDate, 1);
    if (endExclusive <= startDate) endExclusive = addDays(startDate, 1);
    return {
      startMs: dayStart(startDate, zone),
      endMs: dayStart(endExclusive, zone),
      allDay: true,
      startDate,
      endDate: addDays(endExclusive, -1),
      component: c,
    };
  }
  const startMs = instantOf(start, startTz, zone);
  let endMs = startMs;
  if (endTime) {
    endMs = instantOf(endTime, tzidOf(c.getFirstProperty("dtend")), zone);
  } else if (duration instanceof ICAL.Duration) {
    endMs = startMs + duration.toSeconds() * 1000;
  }
  if (endMs < startMs) endMs = startMs;
  return {
    startMs,
    endMs,
    allDay: false,
    startDate: null,
    endDate: null,
    component: c,
  };
}

function isRecurring(c: Component): boolean {
  return c.hasProperty("rrule") || c.hasProperty("rdate");
}

function baseItem(
  c: Component,
  kind: CaldavItemKind,
  ctx: ItemContext,
  notesMax: number | undefined,
): CaldavItem {
  const proposal = text(c, PROPOSAL_PROPERTY.toLowerCase());
  return {
    itemRef: ctx.itemRef,
    brokkItemId: proposal,
    collection: ctx.collection,
    kind,
    title: text(c, "summary"),
    allDay: null,
    start: null,
    end: null,
    startDate: null,
    endDate: null,
    due: null,
    dueDate: null,
    completed: null,
    location: text(c, "location"),
    notes: cut(text(c, "description"), notesMax),
    recurring: isRecurring(c),
    version: ctx.version,
  };
}

function withSpan(item: CaldavItem, s: Instance | null): CaldavItem {
  if (!s) return { ...item, allDay: false };
  return s.allDay
    ? {
        ...item,
        allDay: true,
        startDate: s.startDate,
        endDate: s.endDate,
      }
    : {
        ...item,
        allDay: false,
        start: new Date(s.startMs).toISOString(),
        end: new Date(s.endMs).toISOString(),
      };
}

function taskFields(item: CaldavItem, c: Component, zone: string): CaldavItem {
  const due = timeProp(c, "due");
  const status = text(c, "status")?.toUpperCase() ?? null;
  const out: CaldavItem = { ...item, completed: status === "COMPLETED" };
  if (due) {
    if (due.isDate) out.dueDate = dateOfTime(due);
    else {
      out.due = new Date(
        instantOf(due, tzidOf(c.getFirstProperty("due")), zone),
      ).toISOString();
    }
  }
  return out;
}

/** The item's master component as typed fields; null when it holds no VEVENT or VTODO. */
export function parseItem(
  icalText: string,
  ctx: ItemContext,
  notesMax?: number,
): ParsedItem | null {
  const root = parseCalendar(icalText);
  if (!root) return null;
  const master = masterOf(root);
  if (!master) return null;
  const { component: c, kind } = master;
  const base = baseItem(c, kind, ctx, notesMax);
  const item =
    kind === "event"
      ? withSpan(base, eventSpan(c, ctx.zone))
      : taskFields(base, c, ctx.zone);
  const uid = c.getFirstPropertyValue("uid");
  return { item, uid: typeof uid === "string" ? uid : null };
}

/** The status of a task or event, upper case, or null. */
export function statusOf(icalText: string): string | null {
  const root = parseCalendar(icalText);
  const master = root ? masterOf(root) : null;
  return master
    ? (text(master.component, "status")?.toUpperCase() ?? null)
    : null;
}

/**
 * Every instance of the item's events overlapping [fromMs, toMs), sorted by
 * start, each as an item with LIST_NOTES_MAX notes. Cancelled ones are left
 * out.
 */
export function eventsInWindow(
  icalText: string,
  ctx: ItemContext,
  fromMs: number,
  toMs: number,
): CaldavItem[] {
  const root = parseCalendar(icalText);
  if (!root) return [];
  const all = root.getAllSubcomponents("vevent");
  const master = all.find((c) => !c.hasProperty("recurrence-id"));
  const exceptions = all.filter((c) => c.hasProperty("recurrence-id"));
  const out: CaldavItem[] = [];
  const push = (s: Instance, recurring: boolean) => {
    if (text(s.component, "status")?.toUpperCase() === "CANCELLED") return;
    const overlaps =
      s.endMs > s.startMs
        ? s.startMs < toMs && s.endMs > fromMs
        : s.startMs >= fromMs && s.startMs < toMs;
    if (!overlaps) return;
    const base = baseItem(s.component, "event", ctx, LIST_NOTES_MAX);
    out.push({ ...withSpan(base, s), recurring });
  };

  if (!master) {
    // Only overridden instances were sent: list each as it is.
    for (const c of exceptions) {
      const s = eventSpan(c, ctx.zone);
      if (s) push(s, true);
    }
    return out;
  }
  const first = eventSpan(master, ctx.zone);
  if (!first) return out;
  if (!isRecurring(master)) {
    push(first, false);
    return out;
  }

  const event = new ICAL.Event(master, { exceptions });
  const length = first.endMs - first.startMs;
  const iterator = event.iterator();
  for (let n = 0; n < MAX_ITERATIONS; n++) {
    const next = iterator.next();
    if (!next) break;
    const details = event.getOccurrenceDetails(next);
    const component = details.item.component;
    let s: Instance | null;
    if (component !== master) {
      // An overridden instance: its own DTSTART and DTEND.
      s = eventSpan(component, ctx.zone);
    } else if (next.isDate) {
      const startDate = dateOfTime(next);
      const days = Math.max(1, Math.round(length / DAY_MS));
      s = {
        startMs: dayStart(startDate, ctx.zone),
        endMs: dayStart(addDays(startDate, days), ctx.zone),
        allDay: true,
        startDate,
        endDate: addDays(startDate, days - 1),
        component,
      };
    } else {
      const startMs = instantOf(
        next,
        tzidOf(master.getFirstProperty("dtstart")),
        ctx.zone,
      );
      s = {
        startMs,
        endMs: startMs + length,
        allDay: false,
        startDate: null,
        endDate: null,
        component,
      };
    }
    if (!s) continue;
    // Past the window: the instants only grow from here.
    if (s.startMs >= toMs && component === master) break;
    push(s, true);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Comparison for "already applied"

function normText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+$/u, "");
  return t === "" ? null : t;
}

function sameInstant(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string") return a === b;
  return Date.parse(a) === Date.parse(b);
}

/**
 * True when every field the proposal sets equals the item's value, after
 * normalizing: text trimmed of trailing spaces, "" equal to absent,
 * timestamps as instants, dates as dates. `endDate` absent with `startDate`
 * set means the same day. Keys `itemRef`, `ifMatch` and `collection` are
 * not compared.
 */
export function fieldsEqual(
  fields: Readonly<Record<string, unknown>>,
  item: CaldavItem,
): boolean {
  for (const [key, value] of Object.entries(fields)) {
    switch (key) {
      case "itemRef":
      case "ifMatch":
      case "collection":
        continue;
      case "title":
      case "location":
      case "notes":
        if (normText(value) !== normText(item[key])) return false;
        continue;
      case "start":
      case "end":
      case "due":
        if (!sameInstant(value, item[key])) return false;
        continue;
      case "startDate":
      case "dueDate":
        if (value !== item[key]) return false;
        continue;
      case "endDate":
        if (value !== item.endDate) return false;
        continue;
      case "allDay":
      case "completed":
        if (value !== item[key]) return false;
        continue;
      default:
        return false;
    }
  }
  if (
    fields["allDay"] === true &&
    fields["startDate"] !== undefined &&
    fields["endDate"] === undefined &&
    item.endDate !== fields["startDate"]
  ) {
    return false;
  }
  return true;
}

/** The day of an instant in `zone`, for due ordering and busy days. */
export function dayOfInstant(iso: string, zone: string): string {
  return dayOf(Date.parse(iso), zone);
}
