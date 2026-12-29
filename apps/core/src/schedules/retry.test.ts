// When a failed timer run is tried again.

import { describe, expect, it } from "vitest";
import { retryTime } from "./retry.js";

const TZ = "Asia/Bangkok";
const at = (hhmm: string) => new Date(`2026-11-18T${hhmm}:00+07:00`);

describe("retryTime", () => {
  const daily = { times: ["06:00"], days: null };

  it("waits 5, 15 and 45 minutes, then gives up", () => {
    expect(retryTime(daily, 0, at("06:01"), TZ)).toEqual(at("06:06"));
    expect(retryTime(daily, 1, at("06:07"), TZ)).toEqual(at("06:22"));
    expect(retryTime(daily, 2, at("06:23"), TZ)).toEqual(at("07:08"));
    expect(retryTime(daily, 3, at("07:09"), TZ)).toBeUndefined();
  });

  it("adds the timer's own delay", () => {
    expect(retryTime(daily, 0, at("06:01"), TZ, 60_000)).toEqual(at("06:07"));
  });

  it("gives up when the next set time comes first, or at the same time", () => {
    const hourly = { times: ["06:00", "07:00"], days: null };
    expect(retryTime(hourly, 2, at("06:14"), TZ)).toEqual(at("06:59"));
    expect(retryTime(hourly, 2, at("06:15"), TZ)).toBeUndefined();
    expect(retryTime(hourly, 2, at("06:23"), TZ)).toBeUndefined();
  });
});
