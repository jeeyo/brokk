import { describe, expect, it } from "vitest";
import type { IntegrationStatus } from "./api/client";
import {
  bannerText,
  formatDuration,
  formatTime,
  hasSession,
  isServiceOnly,
  lastCheckAt,
  loginRunning,
  qrPath,
  signInErrorText,
} from "./integrations";

function line(over: Partial<IntegrationStatus> = {}): IntegrationStatus {
  return {
    name: "line",
    capabilities: ["events", "read"],
    connection: "connected",
    disconnectedSince: null,
    lastHeartbeatAt: null,
    service: "listening",
    periods: [],
    ...over,
  };
}

describe("bannerText", () => {
  const now = new Date(2026, 10, 17, 15, 0);

  it("is empty while connected", () => {
    expect(bannerText(line(), now)).toBeUndefined();
  });

  it("names the time a disconnection started", () => {
    const since = new Date(2026, 10, 17, 14, 2).toISOString();
    expect(
      bannerText(
        line({ connection: "disconnected", disconnectedSince: since }),
        now,
      ),
    ).toBe("LINE disconnected since 14:02");
  });

  it("adds the day when it started on another day", () => {
    const since = new Date(2026, 10, 16, 9, 5).toISOString();
    expect(
      bannerText(
        line({ connection: "disconnected", disconnectedSince: since }),
        now,
      ),
    ).toBe("LINE disconnected since 16 Nov 09:05");
  });

  it("says LINE is not set up when it never connected", () => {
    expect(
      bannerText(
        line({ connection: "never_connected", service: "needs_login" }),
        now,
      ),
    ).toBe("LINE is not set up");
  });
});

describe("formatting", () => {
  it("formats durations", () => {
    expect(formatDuration(45_000)).toBe("45 s");
    expect(formatDuration(180_000)).toBe("3 min");
    expect(formatDuration(65 * 60_000)).toBe("1 h 5 min");
    expect(formatDuration(120 * 60_000)).toBe("2 h");
  });

  it("returns nothing for a bad time", () => {
    expect(formatTime("not a time")).toBe("");
  });
});

describe("login helpers", () => {
  it("polls only while a login runs", () => {
    expect(loginRunning(undefined)).toBe(false);
    for (const state of ["starting", "qr", "pin"] as const)
      expect(loginRunning({ state })).toBe(true);
    for (const state of ["idle", "logged_in", "failed"] as const)
      expect(loginRunning({ state })).toBe(false);
  });

  it("asks for a confirmation only when a session exists", () => {
    expect(hasSession(line())).toBe(true);
    expect(
      hasSession(
        line({ connection: "never_connected", service: "needs_login" }),
      ),
    ).toBe(false);
    expect(
      hasSession(line({ connection: "disconnected", service: "connecting" })),
    ).toBe(true);
  });
});

describe("qrPath", () => {
  it("draws a square code without the address as text", () => {
    const { size, d } = qrPath("line-fake://login/1");
    expect(size).toBeGreaterThanOrEqual(21);
    expect(d.length).toBeGreaterThan(0);
    expect(d).not.toContain("line-fake");
    expect(d).toMatch(/^(M\d+ \d+h1v1h-1z)+$/);
  });
});

describe("the calendar server banner (Phase 5)", () => {
  const caldav = (service: string) =>
    ({
      name: "caldav",
      capabilities: ["read", "action"],
      connection: "none",
      disconnectedSince: null,
      lastHeartbeatAt: null,
      service,
      periods: [],
      lastCheckAt: "2026-11-18T03:00:00.000Z",
    }) as unknown as IntegrationStatus;

  it("shows 'The calendar server cannot be reached.' unless it is listening", () => {
    expect(bannerText(caldav("listening"))).toBeUndefined();
    expect(bannerText(caldav("connecting"))).toBe(
      "The calendar server cannot be reached.",
    );
    expect(bannerText(caldav("unreachable"))).toBe(
      "The calendar server cannot be reached.",
    );
    expect(isServiceOnly(caldav("listening"))).toBe(true);
    expect(lastCheckAt(caldav("listening"))).toBe("2026-11-18T03:00:00.000Z");
  });

  it("says a password integration that needs a sign-in is not signed in", () => {
    const c = {
      ...caldav("needs_login"),
      login: "password",
    } as IntegrationStatus;
    expect(bannerText(c)).toBe("Calendar is not signed in");
    expect(signInErrorText("freshrss", "refused")).toBe(
      "FreshRSS refused that user name and password.",
    );
  });
});
