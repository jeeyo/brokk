// Item text, parsing, comparison, time zones and settings, without a server.
import { describe, expect, it } from "vitest";
import { SettingsError, loadSettings } from "./config.js";
import {
  applyChange,
  buildEvent,
  buildTask,
  escapeText,
  foldLine,
  unfold,
} from "./ical.js";
import { fieldsEqual, parseItem } from "./values.js";
import { dayStart, isFixedOffset, wallToInstant } from "./zone.js";

const P = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-11-18T03:00:00Z");
const ctx = {
  itemRef: "owner/c/x.ics",
  collection: "owner/c",
  version: '"v"',
  zone: "Asia/Bangkok",
};

describe("ical text", () => {
  it("escapes text values", () => {
    expect(escapeText("a\\b;c,d\ne\r\nf")).toBe("a\\\\b\\;c\\,d\\ne\\nf");
  });

  it("folds at 75 octets without splitting a UTF-8 character", () => {
    const line = `SUMMARY:${"ก".repeat(60)}`;
    const folded = foldLine(line);
    const parts = folded.split("\r\n");
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(Buffer.byteLength(p, "utf8")).toBeLessThanOrEqual(75);
      expect(p).not.toContain("�");
    }
    expect(unfold(folded)).toEqual([line]);
  });

  it("writes UTC times for a zone with daylight saving, with no VTIMEZONE", () => {
    expect(isFixedOffset("Asia/Bangkok", 2026)).toBe(true);
    expect(isFixedOffset("Europe/London", 2026)).toBe(false);
    const text = buildEvent(
      P,
      {
        title: "x",
        allDay: false,
        start: "2026-07-01T10:00:00+01:00",
        end: "2026-07-01T11:00:00+01:00",
      },
      "Europe/London",
      NOW,
    );
    expect(text).toContain("DTSTART:20260701T090000Z\r\n");
    expect(text).not.toContain("VTIMEZONE");
  });

  it("changes only the managed properties it sets", () => {
    const original = buildTask(
      P,
      { title: "Pay", dueDate: "2026-11-30", notes: "old" },
      "Asia/Bangkok",
      NOW,
    ).replace(
      "END:VTODO",
      "CATEGORIES:home\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT1H\r\nEND:VALARM\r\nEND:VTODO",
    );
    const changed = applyChange(
      original,
      "task",
      { notes: "", completed: true },
      "Asia/Bangkok",
      NOW,
    );
    expect(changed).toContain("CATEGORIES:home\r\n");
    expect(changed).toContain("DUE;VALUE=DATE:20261130\r\n");
    expect(changed).not.toContain("DESCRIPTION");
    expect(changed).toContain("STATUS:COMPLETED\r\n");
    expect(changed).toContain("SEQUENCE:1\r\n");
    expect(changed).toContain("BEGIN:VALARM\r\nACTION:DISPLAY\r\n");
    // The alarm stays after the task's own properties.
    expect(changed.indexOf("STATUS:COMPLETED")).toBeLessThan(
      changed.indexOf("BEGIN:VALARM"),
    );
  });
});

describe("parsing", () => {
  it("reads a floating time and an unknown TZID in the platform zone", () => {
    const text = [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:a",
      "DTSTART:20261121T190000",
      "DTEND;TZID=Not/AZone:20261121T200000",
      "SUMMARY:Trailing   ",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const p = parseItem(text, ctx);
    expect(p?.item).toMatchObject({
      kind: "event",
      allDay: false,
      start: "2026-11-21T12:00:00.000Z",
      end: "2026-11-21T13:00:00.000Z",
      brokkItemId: null,
      recurring: false,
    });
    expect(p?.uid).toBe("a");
  });

  it("reads a TZID defined only by the item's VTIMEZONE", () => {
    const text = [
      "BEGIN:VCALENDAR",
      "BEGIN:VTIMEZONE",
      "TZID:SE Asia Standard Time",
      "BEGIN:STANDARD",
      "DTSTART:16010101T000000",
      "TZOFFSETFROM:+0700",
      "TZOFFSETTO:+0700",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:b",
      'DTSTART;TZID="SE Asia Standard Time":20261121T190000',
      "DURATION:PT90M",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    expect(parseItem(text, ctx)?.item).toMatchObject({
      start: "2026-11-21T12:00:00.000Z",
      end: "2026-11-21T13:30:00.000Z",
    });
  });

  it("reads brokk's own items back as written", () => {
    const text = buildEvent(
      P,
      {
        title: "Trip, long",
        allDay: true,
        startDate: "2026-11-21",
        endDate: "2026-11-23",
        location: "Chiang Mai",
      },
      "Asia/Bangkok",
      NOW,
    );
    const item = parseItem(text, ctx)?.item;
    expect(item).toMatchObject({
      brokkItemId: P,
      title: "Trip, long",
      allDay: true,
      startDate: "2026-11-21",
      endDate: "2026-11-23",
      location: "Chiang Mai",
      notes: null,
    });
    if (!item) throw new Error("no item");
    expect(
      fieldsEqual(
        {
          itemRef: "x",
          ifMatch: "y",
          title: "Trip, long  ",
          allDay: true,
          startDate: "2026-11-21",
          endDate: "2026-11-23",
          notes: "",
        },
        item,
      ),
    ).toBe(true);
    expect(fieldsEqual({ endDate: "2026-11-22" }, item)).toBe(false);
    expect(fieldsEqual({ allDay: true, startDate: "2026-11-21" }, item)).toBe(
      false,
    );
  });

  it("compares timestamps as instants", () => {
    const text = buildEvent(
      P,
      {
        title: "x",
        allDay: false,
        start: "2026-11-21T19:00:00+07:00",
        end: "2026-11-21T20:00:00+07:00",
      },
      "Asia/Bangkok",
      NOW,
    );
    const item = parseItem(text, ctx)?.item;
    if (!item) throw new Error("no item");
    expect(fieldsEqual({ start: "2026-11-21T12:00:00Z" }, item)).toBe(true);
    expect(fieldsEqual({ start: "2026-11-21T12:01:00Z" }, item)).toBe(false);
  });
});

describe("zones", () => {
  it("turns wall-clock time into instants", () => {
    expect(new Date(dayStart("2026-11-21", "Asia/Bangkok")).toISOString()).toBe(
      "2026-11-20T17:00:00.000Z",
    );
    expect(
      new Date(
        wallToInstant(
          { year: 2026, month: 7, day: 1, hour: 10, minute: 0, second: 0 },
          "Europe/London",
        ),
      ).toISOString(),
    ).toBe("2026-07-01T09:00:00.000Z");
  });
});

describe("settings", () => {
  const env = {
    BROKK_CALDAV_API_TOKEN: "ab".repeat(32),
    BROKK_RADICALE_URL: "http://radicale:5232/",
  };

  it("reads defaults", () => {
    expect(loadSettings(env)).toMatchObject({
      radicaleUrl: "http://radicale:5232",
      stateDir: "/state",
      eventsCollection: "brokk-events",
      tasksCollection: "brokk-tasks",
      timeoutMs: 5000,
      healthSeconds: 30,
      timeZone: "Asia/Bangkok",
      port: 8080,
    });
  });

  it("names a missing or wrong setting, never its value", () => {
    for (const name of Object.keys(env)) {
      const e = { ...env, [name]: undefined };
      expect(() => loadSettings(e)).toThrow(SettingsError);
      expect(() => loadSettings(e)).toThrow(name);
    }
    expect(() =>
      loadSettings({ ...env, BROKK_CALDAV_API_TOKEN: "short" }),
    ).toThrow("BROKK_CALDAV_API_TOKEN");
    expect(() =>
      loadSettings({ ...env, BROKK_RADICALE_URL: "http://u:secret@x" }),
    ).not.toThrow("secret");
    expect(() =>
      loadSettings({ ...env, BROKK_RADICALE_TIMEOUT_MS: "10000" }),
    ).toThrow("BROKK_RADICALE_TIMEOUT_MS");
    expect(() =>
      loadSettings({ ...env, BROKK_CALDAV_EVENTS_COLLECTION: "../x" }),
    ).toThrow("BROKK_CALDAV_EVENTS_COLLECTION");
    expect(() =>
      loadSettings({ ...env, BROKK_TIME_ZONE: "Mars/Base" }),
    ).toThrow("BROKK_TIME_ZONE");
  });
});
