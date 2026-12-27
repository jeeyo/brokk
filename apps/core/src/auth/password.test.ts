// The password login (BROKK_LOGIN=password): the hash, the routes, the
// limit on failures, and the settings.

import { describe, expect, it } from "vitest";
import { buildServer } from "../http/server.js";
import { loadConfig } from "../config.js";
import { hashPassword, PasswordLogin, verifyPassword } from "./password.js";
import { MemorySessionStore, SESSION_COOKIE, Sessions } from "./session.js";

const ORIGIN = "https://brokk.example.test";
const KEY = Buffer.from("cd".repeat(32), "hex");

async function app(clock = { t: Date.now() }) {
  const store = new MemorySessionStore();
  const sessions = new Sessions(KEY, store);
  const login = new PasswordLogin({
    config: {
      password: { username: "owner", hash: await hashPassword("right one") },
      ownerSubject: "password:owner",
    },
    sessions,
    now: () => clock.t,
  });
  const server = buildServer({
    publicOrigin: ORIGIN,
    sessions,
    login,
    checkDatabase: async () => true,
    webDist: "/nonexistent-web-dist",
  });
  return { server, store, clock };
}

const post = (body: unknown) => ({
  method: "POST" as const,
  url: "/auth/login",
  headers: { origin: ORIGIN, "content-type": "application/json" },
  payload: JSON.stringify(body),
});

describe("password hash", () => {
  it("matches its own password only", async () => {
    const hash = await hashPassword("correct horse");
    expect(hash).toMatch(
      /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/,
    );
    expect(await verifyPassword("correct horse", hash)).toBe(true);
    expect(await verifyPassword("correct horsE", hash)).toBe(false);
    expect(await verifyPassword("x", "not a hash")).toBe(false);
  });

  it("salts each hash", async () => {
    expect(await hashPassword("same")).not.toBe(await hashPassword("same"));
  });
});

describe("password login routes", () => {
  it("sends GET /auth/login to the login page, keeping a local returnTo", async () => {
    const { server } = await app();
    const res = await server.inject({
      method: "GET",
      url: "/auth/login?returnTo=%2Fbots%2Fx",
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("/login?returnTo=%2Fbots%2Fx");
    const away = await server.inject({
      method: "GET",
      url: "/auth/login?returnTo=https%3A%2F%2Fevil.example.test",
    });
    expect(away.headers.location).toBe("/login");
  });

  it("starts a session for the owner's username and password", async () => {
    const { server, store } = await app();
    const res = await server.inject(
      post({ username: "owner", password: "right one", returnTo: "/feed" }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ returnTo: "/feed" });
    expect(String(res.headers["set-cookie"])).toContain(`${SESSION_COOKIE}=`);
    expect(store.rows.size).toBe(1);
  });

  it("refuses a wrong password or username with no session", async () => {
    const { server, store } = await app();
    for (const body of [
      { username: "owner", password: "wrong" },
      { username: "someone", password: "right one" },
    ]) {
      const res = await server.inject(post(body));
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "wrong_login" });
    }
    expect(store.rows.size).toBe(0);
  });

  it("refuses a login from another origin", async () => {
    const { server } = await app();
    const res = await server.inject({
      ...post({ username: "owner", password: "right one" }),
      headers: {
        origin: "https://evil.example.test",
        "content-type": "application/json",
      },
    });
    expect(res.statusCode).toBe(403);
  });

  it("stops trying after 5 failures in 15 minutes, even with the right password", async () => {
    const { server, clock } = await app();
    for (let i = 0; i < 5; i++) {
      expect(
        (await server.inject(post({ username: "owner", password: "no" })))
          .statusCode,
      ).toBe(401);
    }
    const blocked = await server.inject(
      post({ username: "owner", password: "right one" }),
    );
    expect(blocked.statusCode).toBe(429);
    clock.t += 15 * 60_000 + 1;
    const later = await server.inject(
      post({ username: "owner", password: "right one" }),
    );
    expect(later.statusCode).toBe(200);
  });

  it("rejects a body without strings", async () => {
    const { server } = await app();
    const res = await server.inject(post({ username: 1, password: null }));
    expect(res.statusCode).toBe(400);
  });
});

describe("BROKK_LOGIN settings", () => {
  const base = {
    BROKK_DATABASE_URL: "postgres://brokk:pw@localhost:5432/brokk",
    BROKK_PUBLIC_URL: ORIGIN,
    BROKK_SESSION_KEY: "ab".repeat(32),
  };

  it("needs only a username and hash with password login", async () => {
    const hash = await hashPassword("pw");
    const config = loadConfig({
      ...base,
      BROKK_LOGIN: "password",
      BROKK_OWNER_USERNAME: "owner",
      BROKK_OWNER_PASSWORD_HASH: hash,
    });
    expect(config.login).toBe("password");
    expect(config.oidc).toBeUndefined();
    expect(config.password).toEqual({ username: "owner", hash });
    expect(config.ownerSubject).toBe("password:owner");
  });

  it("refuses a password login without a valid hash, or an unknown kind", () => {
    expect(() =>
      loadConfig({
        ...base,
        BROKK_LOGIN: "password",
        BROKK_OWNER_USERNAME: "owner",
      }),
    ).toThrow(/BROKK_OWNER_PASSWORD_HASH/);
    expect(() =>
      loadConfig({
        ...base,
        BROKK_LOGIN: "password",
        BROKK_OWNER_USERNAME: "owner",
        BROKK_OWNER_PASSWORD_HASH: "plain-text",
      }),
    ).toThrow(/BROKK_OWNER_PASSWORD_HASH/);
    expect(() => loadConfig({ ...base, BROKK_LOGIN: "magic" })).toThrow(
      /BROKK_LOGIN/,
    );
  });

  it("keeps OIDC as the default and requires its settings", () => {
    expect(() => loadConfig(base)).toThrow(/BROKK_OIDC_ISSUER/);
  });
});
