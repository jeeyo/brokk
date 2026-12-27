// Runs the real openid-client flow against the login fake, in-process: the
// fake's handler stands in for the network.

import { beforeAll, describe, expect, it } from "vitest";
import {
  accounts,
  createOidcFake,
  type OidcFakeHandler,
} from "../../../../test/fakes/oidc-fake.ts";
import {
  buildTestApp,
  setCookie,
  testConfig,
  type TestApp,
} from "../test-support.js";
import { buildServer } from "../http/server.js";
import { isOwner, LOGIN_COOKIE, OidcLogin, safeReturnTo } from "./oidc.js";
import { SESSION_COOKIE, Sessions } from "./session.js";

let fake: OidcFakeHandler;

beforeAll(() => {
  fake = createOidcFake({ issuer: "https://login.example.test" });
});

function appForFake(): TestApp {
  return buildTestApp(
    {
      ...testConfig,
      ownerSubject: accounts.owner.sub,
      oidc: { ...testConfig.oidc, issuer: new URL(fake.issuer) },
    },
    (url, options) => fake.fetch(url, options as RequestInit),
  );
}

/** Runs the whole login as the given fake account; returns the callback response. */
async function loginAs(
  t: TestApp,
  account: "owner" | "stranger",
  startUrl = "/auth/login",
) {
  const start = await t.app.inject({ method: "GET", url: startUrl });
  expect(start.statusCode).toBe(302);
  const loginCookie = setCookie(start.headers, LOGIN_COOKIE);
  expect(loginCookie).toBeDefined();

  const authorize = new URL(String(start.headers.location));
  expect(authorize.origin).toBe(new URL(fake.issuer).origin);
  authorize.searchParams.set("account", account);
  const atFake = await fake.handle(new Request(authorize));
  expect(atFake.status).toBe(302);
  const back = new URL(atFake.headers.get("location") ?? "");
  expect(back.origin).toBe(testConfig.publicOrigin);

  return t.app.inject({
    method: "GET",
    url: `${back.pathname}${back.search}`,
    headers: { cookie: loginCookie ?? "" },
  });
}

describe("owner-only login", () => {
  it("isOwner accepts only the exact owner subject", () => {
    expect(isOwner("owner-sub", "owner-sub")).toBe(true);
    expect(isOwner("someone-else", "owner-sub")).toBe(false);
    expect(isOwner("OWNER-SUB", "owner-sub")).toBe(false);
    expect(isOwner("", "owner-sub")).toBe(false);
    expect(isOwner(undefined, "owner-sub")).toBe(false);
  });

  it("creates a session row and cookie for the owner", async () => {
    const t = appForFake();
    try {
      const res = await loginAs(t, "owner");
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("/");
      expect(t.store.rows.size).toBe(1);
      const row = [...t.store.rows.values()][0];
      expect(row?.subject).toBe(accounts.owner.sub);

      const raw = ([] as string[])
        .concat(res.headers["set-cookie"] as string | string[])
        .find((c) => c.startsWith(`${SESSION_COOKIE}=`));
      expect(raw).toMatch(/HttpOnly/);
      expect(raw).toMatch(/Secure/);
      expect(raw).toMatch(/SameSite=Lax/);
      expect(raw).toMatch(/Max-Age=2592000/);

      const me = await t.app.inject({
        method: "GET",
        url: "/api/me",
        headers: { cookie: setCookie(res.headers, SESSION_COOKIE) ?? "" },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toEqual({
        displayName: accounts.owner.name,
        role: "admin",
        userId: "00000000-0000-4000-8000-000000000001",
      });
    } finally {
      await t.app.close();
    }
  });

  it("keeps the display name in the session row, so /api/me returns it after a restart", async () => {
    const t = appForFake();
    try {
      const res = await loginAs(t, "owner");
      expect(res.statusCode).toBe(302);
      const row = [...t.store.rows.values()][0];
      expect(row?.displayName).toBe(accounts.owner.name);
      const cookie = setCookie(res.headers, SESSION_COOKIE) ?? "";

      // A new process: nothing in memory but the same session rows.
      const sessions = new Sessions(testConfig.sessionKey, t.store);
      const restarted = buildServer({
        publicOrigin: testConfig.publicOrigin,
        sessions,
        login: new OidcLogin({ config: testConfig, sessions }),
        checkDatabase: async () => true,
        webDist: "/nonexistent-web-dist",
      });
      try {
        const me = await restarted.inject({
          method: "GET",
          url: "/api/me",
          headers: { cookie },
        });
        expect(me.statusCode).toBe(200);
        expect(me.json()).toEqual({
          displayName: accounts.owner.name,
          role: "admin",
          userId: "00000000-0000-4000-8000-000000000001",
        });
      } finally {
        await restarted.close();
      }
    } finally {
      await t.app.close();
    }
  });

  it("refuses the stranger with 'not allowed' and creates no session row", async () => {
    const t = appForFake();
    try {
      const res = await loginAs(t, "stranger");
      expect(res.statusCode).toBe(403);
      expect(res.body).toContain("Not allowed");
      expect(t.store.rows.size).toBe(0);
      expect(setCookie(res.headers, SESSION_COOKIE)).toBeUndefined();
    } finally {
      await t.app.close();
    }
  });

  it("refuses a callback with no login cookie and creates nothing", async () => {
    const t = appForFake();
    try {
      const res = await t.app.inject({
        method: "GET",
        url: "/auth/callback?code=x&state=y",
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("/auth/login");
      expect(t.store.rows.size).toBe(0);
    } finally {
      await t.app.close();
    }
  });
});

describe("safeReturnTo", () => {
  it("keeps a local path with its query", () => {
    expect(safeReturnTo("/integrations")).toBe("/integrations");
    expect(safeReturnTo("/alerts?id=1")).toBe("/alerts?id=1");
  });

  it("refuses anything that could leave the site or loop into login", () => {
    for (const bad of [
      "https://evil.example.test/",
      "//evil.example.test/x",
      "/\\evil.example.test",
      "/ x",
      "javascript:alert(1)",
      "integrations",
      "/auth/login",
      "/auth/callback?code=1",
      "",
      undefined,
      42,
      "/" + "a".repeat(600),
    ]) {
      expect(safeReturnTo(bad)).toBe("/");
    }
  });
});

describe("returning to the page asked for", () => {
  it("sends the owner back to the page asked for after login", async () => {
    const t = appForFake();
    try {
      const done = await loginAs(
        t,
        "owner",
        "/auth/login?returnTo=%2Fintegrations",
      );
      expect(done.statusCode).toBe(302);
      expect(done.headers.location).toBe("/integrations");
    } finally {
      await t.app.close();
    }
  });

  it("sends the owner to / when the return path is outside the site", async () => {
    const t = appForFake();
    try {
      const done = await loginAs(
        t,
        "owner",
        "/auth/login?returnTo=%2F%2Fevil.example.test%2F",
      );
      expect(done.headers.location).toBe("/");
    } finally {
      await t.app.close();
    }
  });
});
