// The browser tests' clock control (Phase 8):
// absent unless BROKK_TEST_CLOCK=on, never set by a deployment; with it,
// POST /api/test/clock sets, advances or resets the offset clock, runs the
// checks once and answers { now }.
import { describe, expect, it, vi } from "vitest";
import { OidcLogin } from "../../auth/oidc.js";
import {
  MemorySessionStore,
  SESSION_COOKIE,
  Sessions,
  sign,
} from "../../auth/session.js";
import { OffsetClock } from "../../clock.js";
import { loadConfig } from "../../config.js";
import { testConfig } from "../../test-support.js";
import { buildServer } from "../server.js";

const origin = testConfig.publicOrigin;
const REAL = Date.parse("2026-11-19T03:00:00.000Z");

function setup(withClock: boolean) {
  const store = new MemorySessionStore();
  const sessions = new Sessions(testConfig.sessionKey, store);
  let real = REAL;
  const clock = new OffsetClock(() => real);
  const tick = vi.fn(async () => {});
  const app = buildServer({
    publicOrigin: origin,
    sessions,
    login: new OidcLogin({ config: testConfig, sessions }),
    checkDatabase: async () => true,
    webDist: "/nonexistent-web-dist",
    ...(withClock ? { testClock: { clock, tick } } : {}),
  });
  const cookie = async () => {
    const now = new Date();
    const row = await store.create(
      testConfig.ownerSubject,
      null,
      now,
      new Date(now.getTime() + 60_000),
    );
    return `${SESSION_COOKIE}=${row.id}.${sign(testConfig.sessionKey, row.id)}`;
  };
  const post = async (body: unknown, headers: Record<string, string> = {}) =>
    app.inject({
      method: "POST",
      url: "/api/test/clock",
      headers: {
        origin,
        cookie: await cookie(),
        "content-type": "application/json",
        ...headers,
      },
      payload: JSON.stringify(body),
    });
  return {
    app,
    clock,
    tick,
    post,
    cookie,
    moveReal: (ms: number) => {
      real += ms;
    },
  };
}

describe("the test clock control", () => {
  it("does not exist without BROKK_TEST_CLOCK=on", async () => {
    const { app, post, tick } = setup(false);
    const res = await post({ advanceMs: 1000 });
    expect(res.statusCode).toBe(404);
    expect(tick).not.toHaveBeenCalled();
    await app.close();
  });

  it("sets, advances and resets the clock, running the checks before answering", async () => {
    const { app, clock, tick, post, moveReal } = setup(true);
    let res = await post({ set: "2026-11-20T06:00:00.000Z" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ now: "2026-11-20T06:00:00.000Z" });
    expect(tick).toHaveBeenCalledTimes(1);

    // It keeps moving with the real time.
    moveReal(5000);
    expect(clock.now().toISOString()).toBe("2026-11-20T06:00:05.000Z");

    res = await post({ advanceMs: 600_000 });
    expect(res.json()).toEqual({ now: "2026-11-20T06:10:05.000Z" });

    res = await post({ reset: true });
    expect(res.json()).toEqual({ now: new Date(REAL + 5000).toISOString() });
    expect(tick).toHaveBeenCalledTimes(3);
    await app.close();
  });

  it("answers GET without moving the clock", async () => {
    const { app, cookie, tick } = setup(true);
    const res = await app.inject({
      method: "GET",
      url: "/api/test/clock",
      headers: { cookie: await cookie() },
    });
    expect(res.json()).toEqual({ now: new Date(REAL).toISOString() });
    expect(tick).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses a bad body, no session and another origin", async () => {
    const { app, post, tick } = setup(true);
    for (const [body, field] of [
      [{ set: "not a time" }, "set"],
      [{ advanceMs: "10" }, "advanceMs"],
      [{ reset: false }, "reset"],
      [{ set: "2026-11-20T06:00:00Z", advanceMs: 1 }, "body"],
      [{}, "body"],
    ] as const) {
      const res = await post(body);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: "bad_input", field });
    }
    const noSession = await app.inject({
      method: "POST",
      url: "/api/test/clock",
      headers: { origin, "content-type": "application/json" },
      payload: JSON.stringify({ reset: true }),
    });
    expect([401, 403]).toContain(noSession.statusCode);
    const other = await post(
      { reset: true },
      { origin: "https://evil.example.test" },
    );
    expect(other.statusCode).toBe(403);
    expect(tick).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("BROKK_TEST_CLOCK", () => {
  const base = {
    BROKK_DATABASE_URL: "postgres://u:p@db.example.test/brokk",
    BROKK_PUBLIC_URL: "https://brokk.example.test",
    BROKK_SESSION_KEY: "ab".repeat(32),
    BROKK_OIDC_ISSUER: "https://id.example.test",
    BROKK_OIDC_CLIENT_ID: "c",
    BROKK_OIDC_CLIENT_SECRET: "s",
    BROKK_OWNER_SUBJECT: "o",
  };

  it("is off unless set to on, and refuses other values", () => {
    expect(loadConfig(base).testClock).toBe(false);
    expect(loadConfig({ ...base, BROKK_TEST_CLOCK: "off" }).testClock).toBe(
      false,
    );
    expect(loadConfig({ ...base, BROKK_TEST_CLOCK: "on" }).testClock).toBe(
      true,
    );
    expect(() => loadConfig({ ...base, BROKK_TEST_CLOCK: "yes" })).toThrow(
      /BROKK_TEST_CLOCK/,
    );
  });
});
