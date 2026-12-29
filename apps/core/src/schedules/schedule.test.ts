import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ServiceError } from "../services.js";
import { checkFilter, filterText, matchesFilter } from "./filter.js";
import {
  checkSchedule,
  latestDue,
  nextDue,
  scheduleText,
  startDelayMs,
} from "./schedule.js";
import { localToInstant } from "./time.js";

const TZ = "Asia/Bangkok";
const every6 = { times: ["00:00", "06:00", "12:00", "18:00"], days: null };

describe("timer schedules", () => {
  it("checks a schedule", () => {
    expect(checkSchedule({ times: ["18:00", "06:00"], days: null })).toEqual({
      times: ["06:00", "18:00"],
      days: null,
    });
    expect(
      checkSchedule({ times: ["07:00"], days: ["fri", "mon"] }).days,
    ).toEqual(["mon", "fri"]);
    for (const bad of [
      null,
      { times: [] },
      { times: ["24:00"] },
      { times: ["7:00"] },
      { times: ["07:00", "07:00"] },
      { times: ["07:00"], days: [] },
      { times: ["07:00"], days: ["xyz"] },
      { times: ["07:00"], extra: 1 },
    ]) {
      expect(() => checkSchedule(bad)).toThrow(ServiceError);
    }
  });

  it("finds the latest due time after the last one handled", () => {
    const now = new Date("2026-11-18T05:10:00Z"); // 12:10 in Bangkok
    const due = latestDue(every6, now, new Date("2026-11-17T23:00:00Z"), TZ);
    expect(due?.toISOString()).toBe("2026-11-18T05:00:00.000Z");
    expect(
      latestDue(every6, now, new Date("2026-11-18T05:00:00Z"), TZ),
    ).toBeUndefined();
    expect(nextDue(every6, now, TZ)?.toISOString()).toBe(
      "2026-11-18T11:00:00.000Z",
    );
  });

  it("respects days", () => {
    // 2026-11-18 is a Wednesday.
    const s = { times: ["07:00"], days: ["mon" as const] };
    const due = latestDue(
      s,
      new Date("2026-11-18T05:00:00Z"),
      new Date("2026-11-01T00:00:00Z"),
      TZ,
    );
    expect(due?.toISOString()).toBe("2026-11-16T00:00:00.000Z");
  });

  it("skips a time that does not exist and takes the first of a repeated one", () => {
    // New York, 8 March 2026: 02:30 does not exist; 1 November 2026: 01:30 happens twice.
    expect(
      localToInstant(2026, 3, 8, 2, 30, "America/New_York"),
    ).toBeUndefined();
    expect(
      localToInstant(2026, 11, 1, 1, 30, "America/New_York")?.toISOString(),
    ).toBe("2026-11-01T05:30:00.000Z");
  });

  it("says the schedule in words", () => {
    expect(scheduleText(every6, TZ)).toBe(
      "Every day at 00:00, 06:00, 12:00 and 18:00 (Asia/Bangkok)",
    );
    expect(scheduleText({ times: ["07:00"], days: ["mon", "fri"] }, TZ)).toBe(
      "Every Monday and Friday at 07:00 (Asia/Bangkok)",
    );
  });
});

describe("trigger filters", () => {
  const ev = {
    chatId: "c1",
    chatKind: "group",
    fromOwner: false,
    mentionsOwner: false,
    kind: "text",
    editOf: null as string | null,
  };

  it("fills defaults and ANDs the fields", () => {
    const f = checkFilter({});
    expect(f).toEqual({
      chatKind: "group",
      chatIds: null,
      excludeChatIds: null,
      fromOwner: false,
      mentionsOwner: null,
      kinds: null,
    });
    expect(matchesFilter(f, ev)).toBe(true);
    expect(matchesFilter(f, { ...ev, fromOwner: true })).toBe(false);
    expect(matchesFilter(f, { ...ev, chatKind: "direct" })).toBe(false);
    expect(matchesFilter(f, { ...ev, editOf: "m0" })).toBe(false);
    expect(matchesFilter(f, { ...ev, kind: "unsend" })).toBe(false);
    const g = checkFilter({
      chatIds: ["c2"],
      mentionsOwner: true,
      kinds: ["image"],
    });
    expect(
      matchesFilter(g, {
        ...ev,
        chatId: "c2",
        mentionsOwner: true,
        kind: "image",
      }),
    ).toBe(true);
    expect(matchesFilter(g, { ...ev, chatId: "c2", mentionsOwner: true })).toBe(
      false,
    );
  });

  it("refuses bad filters", () => {
    for (const bad of [
      { chatKind: "x" },
      { chatIds: [] },
      { kinds: ["unsend"] },
      { mentionsOwner: false },
      { other: 1 },
    ]) {
      expect(() => checkFilter(bad)).toThrow(ServiceError);
    }
  });

  it("says the filter in words with chat names", () => {
    expect(filterText(checkFilter({ chatIds: ["c1"] }), { c1: "Family" })).toBe(
      "Group chats; only Family; not your own messages",
    );
  });
});

describe("startDelayMs", () => {
  it("is the same for a timer every time, below the spread, and differs between timers", () => {
    const ids = Array.from({ length: 200 }, () => randomUUID());
    const delays = ids.map((id) => startDelayMs(id, 120));
    expect(ids.map((id) => startDelayMs(id, 120))).toEqual(delays);
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...delays)).toBeLessThan(120_000);
    expect(new Set(delays).size).toBeGreaterThan(20);
    expect(startDelayMs(ids[0] ?? "", 0)).toBe(0);
  });
});
