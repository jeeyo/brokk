// The approval card's date line (Phase 5 addendum, "The approval card"):
// English with the weekday, Thai with the Buddhist-era year, and the
// relative line; and the date range check that catches a Buddhist-era year
// used as a Western one.

import { describe, expect, it } from "vitest";
import type { ToolError } from "../tools/types.js";
import {
  dateLine,
  englishDay,
  localIso,
  parseDay,
  thaiDay,
  WEEKDAYS_TH,
  MONTHS_TH,
} from "./dates.js";
import { checkRange } from "./validate.js";

const TZ = "Asia/Bangkok";
const message = { kind: "message" as const, at: "2026-11-18T03:00:00.000Z" }; // 10:00 Bangkok

describe("date line", () => {
  it("reads 'Saturday 21 November 2026' and 'วันเสาร์ที่ 21 พฤศจิกายน พ.ศ. 2569' for an event on 21 November 2026", () => {
    const line = dateLine(
      {
        kind: "timed",
        start: "2026-11-21T19:00:00+07:00",
        end: "2026-11-21T21:00:00+07:00",
      },
      TZ,
      message,
    );
    expect(line).toEqual({
      text: "Saturday 21 November 2026, 19:00 to 21:00 (Asia/Bangkok)",
      thai: "วันเสาร์ที่ 21 พฤศจิกายน พ.ศ. 2569 เวลา 19:00 ถึง 21:00 น.",
      relative: "3 days after the message (Wednesday 18 November 2026)",
      warning: false,
    });
  });

  it("writes times in the platform zone from UTC instants", () => {
    const line = dateLine(
      {
        kind: "timed",
        start: "2026-11-21T12:00:00.000Z",
        end: "2026-11-21T14:00:00.000Z",
      },
      TZ,
      undefined,
    );
    expect(line?.text).toBe(
      "Saturday 21 November 2026, 19:00 to 21:00 (Asia/Bangkok)",
    );
  });

  it("writes all-day events and several days", () => {
    expect(
      dateLine(
        { kind: "all_day", startDate: "2026-11-21", endDate: "2026-11-21" },
        TZ,
        message,
      ),
    ).toMatchObject({
      text: "Saturday 21 November 2026, all day",
      thai: "วันเสาร์ที่ 21 พฤศจิกายน พ.ศ. 2569 ทั้งวัน",
    });
    expect(
      dateLine(
        { kind: "all_day", startDate: "2026-11-21", endDate: "2026-11-23" },
        TZ,
        message,
      )?.text,
    ).toBe("Saturday 21 to Monday 23 November 2026, all day");
    expect(
      dateLine(
        { kind: "all_day", startDate: "2026-11-30", endDate: "2026-12-02" },
        TZ,
        message,
      )?.text,
    ).toBe("Monday 30 November to Wednesday 2 December 2026, all day");
    expect(
      dateLine(
        { kind: "all_day", startDate: "2026-12-31", endDate: "2027-01-01" },
        TZ,
        message,
      )?.text,
    ).toBe("Thursday 31 December 2026 to Friday 1 January 2027, all day");
  });

  it("writes task due times and days", () => {
    expect(
      dateLine({ kind: "due_time", due: "2026-11-19T08:00:00.000Z" }, TZ, {
        kind: "owner",
        at: "2026-11-18T03:00:00.000Z",
      }),
    ).toEqual({
      text: "Thursday 19 November 2026, 15:00 (Asia/Bangkok)",
      thai: "วันพฤหัสบดีที่ 19 พฤศจิกายน พ.ศ. 2569 เวลา 15:00 น.",
      relative: "1 day after your request",
      warning: false,
    });
    expect(
      dateLine({ kind: "due_date", dueDate: "2027-01-01" }, TZ, undefined),
    ).toMatchObject({
      text: "Friday 1 January 2027",
      thai: "วันศุกร์ที่ 1 มกราคม พ.ศ. 2570",
    });
  });

  it("says 'the same day' for zero days and warns for a date before the message", () => {
    expect(
      dateLine(
        {
          kind: "timed",
          start: "2026-11-18T20:00:00+07:00",
          end: "2026-11-18T22:00:00+07:00",
        },
        TZ,
        message,
      ),
    ).toMatchObject({
      relative: "the same day as the message (Wednesday 18 November 2026)",
      warning: false,
    });
    expect(
      dateLine(
        { kind: "all_day", startDate: "2026-11-16", endDate: "2026-11-16" },
        TZ,
        message,
      ),
    ).toMatchObject({
      relative: "2 days before the message (Wednesday 18 November 2026)",
      warning: true,
    });
  });

  it("counts the message's day in the platform zone, not in UTC", () => {
    // 23:30 Bangkok on the 18th is still the 18th, though UTC says 16:30.
    expect(
      dateLine(
        { kind: "all_day", startDate: "2026-11-19", endDate: "2026-11-19" },
        TZ,
        { kind: "message", at: "2026-11-18T16:30:00.000Z" },
      )?.relative,
    ).toBe("1 day after the message (Wednesday 18 November 2026)");
  });

  it("uses fixed name tables: seven Thai weekdays and twelve Thai months", () => {
    expect(WEEKDAYS_TH).toHaveLength(7);
    expect(MONTHS_TH).toHaveLength(12);
    expect(englishDay({ year: 2027, month: 4, day: 13 })).toBe(
      "Tuesday 13 April 2027",
    );
    expect(thaiDay({ year: 2027, month: 4, day: 13 })).toBe(
      "วันอังคารที่ 13 เมษายน พ.ศ. 2570",
    );
    expect(parseDay("2026-02-30")).toBeUndefined();
  });

  it("writes an instant in the zone with its offset", () => {
    expect(localIso(new Date("2026-11-21T12:00:00.000Z"), TZ)).toBe(
      "2026-11-21T19:00:00+07:00",
    );
  });
});

describe("date range", () => {
  const at = new Date("2026-11-18T03:00:00.000Z");
  const refused = (f: Record<string, unknown>) => {
    try {
      checkRange(f, 30, 1830, at);
      return undefined;
    } catch (err) {
      return (err as ToolError).code;
    }
  };

  it("refuses a proposal dated 2569-11-21 (a Buddhist-era year used as a Western one) with date_out_of_range", () => {
    expect(refused({ startDate: "2569-11-21" })).toBe("date_out_of_range");
    expect(
      refused({
        start: "2569-11-21T19:00:00+07:00",
        end: "2569-11-21T21:00:00+07:00",
      }),
    ).toBe("date_out_of_range");
    expect(refused({ dueDate: "2569-11-21" })).toBe("date_out_of_range");
  });

  it("accepts 30 days back and five years ahead, and refuses beyond", () => {
    expect(refused({ startDate: "2026-11-21" })).toBeUndefined();
    expect(refused({ startDate: "2026-10-20" })).toBeUndefined();
    expect(refused({ startDate: "2026-10-01" })).toBe("date_out_of_range");
    expect(refused({ due: "2031-11-20T00:00:00Z" })).toBeUndefined();
    expect(refused({ due: "2031-12-31T00:00:00Z" })).toBe("date_out_of_range");
  });
});
