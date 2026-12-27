// When the retention pass is due, and its dates (Phase 8 addendum, "The
// retention job"). The steps themselves: retention.db.test.ts.
import { describe, expect, it } from "vitest";
import { cutoffOf, isDue, platformDay } from "./job.js";

const TZ = "Asia/Bangkok";

describe("the retention job's dates", () => {
  it("names the platform day in the platform time zone", () => {
    // 20:00 UTC on the 18th is 03:00 on the 19th in Bangkok.
    expect(platformDay(new Date("2026-11-18T20:00:00Z"), TZ)).toBe(
      "2026-11-19",
    );
  });

  it("is due from 03:30 platform time once a day", () => {
    const at = (iso: string) => new Date(iso);
    expect(isDue(at("2026-11-19T03:29:00+07:00"), TZ, "03:30", undefined)).toBe(
      false,
    );
    expect(isDue(at("2026-11-19T03:30:00+07:00"), TZ, "03:30", undefined)).toBe(
      true,
    );
    expect(
      isDue(at("2026-11-19T03:30:00+07:00"), TZ, "03:30", "2026-11-18"),
    ).toBe(true);
    expect(
      isDue(at("2026-11-19T23:50:00+07:00"), TZ, "03:30", "2026-11-19"),
    ).toBe(false);
  });

  it("cuts off BROKK_RETENTION_DAYS days before now", () => {
    expect(cutoffOf(new Date("2026-11-19T00:00:00Z"), 365).toISOString()).toBe(
      "2025-11-19T00:00:00.000Z",
    );
  });
});
