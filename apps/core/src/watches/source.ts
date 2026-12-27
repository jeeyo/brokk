// What a watch looks at and when: checking it against the integration's
// declaration, relative dates in a read's input, and both in words.

import {
  checkInput,
  watchableReads,
  watchesEvents,
  type CapabilityDeclaration,
  type FieldSpecs,
  type ReadDescription,
} from "@brokk/integration-api";
import type { WatchSource } from "@brokk/db";
import { checkFilter, filterText } from "../schedules/filter.js";
import {
  addLocalDays,
  hhmm,
  isoWithOffset,
  localParts,
  localToInstant,
} from "../schedules/time.js";
import { ServiceError } from "../services.js";

export interface WatchHours {
  from: string;
  to: string;
}

const RELATIVE = /^(now|today)(?:([+-])(\d{1,4})([mhd]))?$/;
const UNIT_MS = { m: 60_000, h: 3_600_000 } as const;

/** "today" is the start of the local day; days are calendar days, so a clock change moves no date. */
function relative(value: string, at: Date, tz: string): Date | undefined {
  const m = RELATIVE.exec(value);
  if (!m) return undefined;
  const n = Number(m[3] ?? 0) * (m[2] === "-" ? -1 : 1);
  const days = m[4] === "d" ? n : 0;
  const d = addLocalDays(at, days, tz);
  const p = localParts(at, tz);
  const [hh, mm] = m[1] === "today" ? [0, 0] : [p.hour, p.minute];
  const base =
    localToInstant(d.year, d.month, d.day, hh, mm, tz) ??
    new Date(at.getTime() + days * 86_400_000);
  return m[4] === "m" || m[4] === "h"
    ? new Date(base.getTime() + n * UNIT_MS[m[4]])
    : base;
}

/** A read's input with "today", "now-6h" and the like turned into the declared date or time. */
export function resolveInput(
  specs: FieldSpecs,
  input: Readonly<Record<string, unknown>>,
  at: Date,
  tz: string,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(input).map(([name, value]) => {
      const type = specs[name]?.type;
      if (
        typeof value !== "string" ||
        (type !== "date" && type !== "timestamp")
      )
        return [name, value];
      const when = relative(value, at, tz);
      if (!when) return [name, value];
      const text = isoWithOffset(when, tz);
      return [name, type === "date" ? text.slice(0, 10) : text];
    }),
  );
}

export function watchedRead(
  d: CapabilityDeclaration,
  name: string,
): ReadDescription | undefined {
  return watchableReads(d).find((r) => r.name === name);
}

/** The capability a bot must hold to watch the source. */
export function capabilityFor(source: WatchSource): "events" | "read" {
  return source.kind === "events" ? "events" : "read";
}

/** Checks a source against its integration's declaration. */
export function checkSource(
  value: unknown,
  declaration: (integration: string) => CapabilityDeclaration | undefined,
  at: Date,
  tz: string,
): WatchSource {
  const bad = (field: string) => new ServiceError("bad_input", field);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw bad("source");
  const v = value as Record<string, unknown>;
  const allowed =
    v["kind"] === "events"
      ? ["kind", "integration", "filter"]
      : ["kind", "integration", "read", "input"];
  for (const k of Object.keys(v))
    if (!allowed.includes(k)) throw bad(`source.${k}`);
  const integration = v["integration"];
  const d =
    typeof integration === "string" ? declaration(integration) : undefined;
  if (typeof integration !== "string" || !d) throw bad("source.integration");
  if (v["kind"] === "events") {
    if (!watchesEvents(d)) throw bad("source.kind");
    // Unlike a trigger: every kind of chat, unless the owner names some.
    const filter = checkFilter(
      { chatKind: null, ...((v["filter"] as object | undefined) ?? {}) },
      "source.filter",
    );
    return { kind: "events", integration, filter };
  }
  if (v["kind"] !== "read") throw bad("source.kind");
  const read =
    typeof v["read"] === "string" ? watchedRead(d, v["read"]) : undefined;
  if (!read) throw bad("source.read");
  const raw = v["input"] ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw bad("source.input");
  const input = Object.fromEntries(
    Object.entries(raw).filter(([, x]) => x !== null && x !== undefined),
  ) as Record<string, string | number | boolean>;
  const checked = checkInput(
    read.input,
    resolveInput(read.input, input, at, tz),
  );
  if (!checked.ok)
    throw bad(checked.field ? `source.input.${checked.field}` : "source.input");
  return { kind: "read", integration, read: read.name, input };
}

/** The source in words, for cards and the bot's page. */
export function sourceText(
  s: WatchSource,
  title: string,
  chatNames: Record<string, string | null> = {},
): string {
  if (s.kind === "events")
    return `${title}: ${filterText(s.filter, chatNames)}`;
  const input = Object.entries(s.input).map(([k, v]) => `${k} ${String(v)}`);
  const read = s.read.replaceAll("_", " ");
  return `${title}: ${read}${input.length ? ` (${input.join(", ")})` : ""}`;
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export function checkHours(value: unknown): WatchHours | null {
  if (value === null) return null;
  const v = value as Partial<WatchHours> | undefined;
  if (
    !v ||
    typeof v !== "object" ||
    Object.keys(v).some((k) => k !== "from" && k !== "to") ||
    typeof v.from !== "string" ||
    typeof v.to !== "string" ||
    !CLOCK.test(v.from) ||
    !CLOCK.test(v.to) ||
    v.from === v.to
  )
    throw new ServiceError("bad_input", "hours");
  return { from: v.from, to: v.to };
}

/** Whether `at` is inside the daily window (`to` is outside it). */
export function inHours(h: WatchHours | null, at: Date, tz: string): boolean {
  if (!h) return true;
  const t = hhmm(at, tz);
  return h.from < h.to ? t >= h.from && t < h.to : t >= h.from || t < h.to;
}

export function timingText(everyMinutes: number, h: WatchHours | null): string {
  const every =
    everyMinutes === 1
      ? "Every minute"
      : everyMinutes % 60 === 0
        ? everyMinutes === 60
          ? "Every hour"
          : `Every ${everyMinutes / 60} hours`
        : `Every ${everyMinutes} minutes`;
  return h ? `${every}, ${h.from} to ${h.to}` : `${every}, all day`;
}
