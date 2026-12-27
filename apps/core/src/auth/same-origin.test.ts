import { afterEach, describe, expect, it } from "vitest";
import { buildTestApp, testConfig, type TestApp } from "../test-support.js";

let t: TestApp | undefined;

afterEach(async () => {
  await t?.app.close();
  t = undefined;
});

describe("same-origin check", () => {
  it("refuses a POST from another origin with 403, even with a valid session", async () => {
    t = buildTestApp();
    const res = await t.app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: {
        origin: "https://evil.example.test",
        cookie: await t.sessionCookie(),
      },
    });
    expect(res.statusCode).toBe(403);
    expect(t.store.rows.size).toBe(1);
  });

  it("refuses a POST with no session with 403", async () => {
    t = buildTestApp();
    const res = await t.app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { origin: testConfig.publicOrigin },
    });
    expect(res.statusCode).toBe(403);
  });

  it("refuses a POST with no Origin header with 403", async () => {
    t = buildTestApp();
    const res = await t.app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie: await t.sessionCookie() },
    });
    expect(res.statusCode).toBe(403);
  });

  it("refuses a POST with a forged session cookie with 403", async () => {
    t = buildTestApp();
    const res = await t.app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: {
        origin: testConfig.publicOrigin,
        cookie: "brokk_session=00000000-0000-4000-8000-000000000000.forged",
      },
    });
    expect(res.statusCode).toBe(403);
  });

  it.each(["PUT", "PATCH", "DELETE"] as const)(
    "refuses %s from another origin with 403, even on an unknown route",
    async (method) => {
      t = buildTestApp();
      const res = await t.app.inject({
        method,
        url: "/api/anything",
        headers: {
          origin: "https://evil.example.test",
          cookie: await t.sessionCookie(),
        },
      });
      expect(res.statusCode).toBe(403);
    },
  );

  it("lets a POST through with the public origin and a valid session", async () => {
    t = buildTestApp();
    const res = await t.app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: {
        origin: testConfig.publicOrigin,
        cookie: await t.sessionCookie(),
      },
    });
    expect(res.statusCode).toBe(204);
    expect(t.store.rows.size).toBe(0);
  });

  it("does not apply to GET", async () => {
    t = buildTestApp();
    const res = await t.app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
  });
});

describe("GET /api/me", () => {
  it("answers 401 with no session", async () => {
    t = buildTestApp();
    const res = await t.app.inject({ method: "GET", url: "/api/me" });
    expect(res.statusCode).toBe(401);
  });

  it("answers the display name with a session", async () => {
    t = buildTestApp();
    const res = await t.app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: await t.sessionCookie() },
    });
    expect(res.statusCode).toBe(200);
    expect(typeof res.json<{ displayName: string }>().displayName).toBe(
      "string",
    );
  });

  it("sends a page request with no session to /auth/login", async () => {
    t = buildTestApp();
    const res = await t.app.inject({ method: "GET", url: "/feed" });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/auth/login?returnTo=%2Ffeed");
  });
});
