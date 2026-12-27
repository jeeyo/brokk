// DbSessionStore against a real PostgreSQL 17: the display name given at
// login is still returned by GET /api/me from a new server (a restart) that
// shares only the database. Skipped when BROKK_TEST_DATABASE_URL is not set
// (the same superuser address @brokk/db's tests use).

import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../http/server.js";
import { testConfig } from "../test-support.js";
import { OidcLogin } from "./oidc.js";
import { SESSION_COOKIE, Sessions, sign } from "./session.js";
import { DbSessionStore } from "./session-store.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";

function serverOn(db: DbClient) {
  const sessions = new Sessions(
    testConfig.sessionKey,
    new DbSessionStore(db.db),
  );
  return {
    sessions,
    app: buildServer({
      publicOrigin: testConfig.publicOrigin,
      sessions,
      login: new OidcLogin({ config: testConfig, sessions }),
      checkDatabase: async () => true,
      webDist: "/nonexistent-web-dist",
    }),
  };
}

describe.skipIf(!adminUrl)("DbSessionStore on PostgreSQL 17", () => {
  // Not "brokk_test_*": @brokk/db's tests drop databases with that prefix.
  const database = `brokk_coretest_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let url: string;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    url = u.toString();
    await runMigrations(url);
  }, 60_000);

  afterAll(async () => {
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  it("keeps the display name across a restart, and falls back to the subject without one", async () => {
    const first = createDb(url, { max: 1 });
    const store = new DbSessionStore(first.db);
    const now = new Date();
    const later = new Date(now.getTime() + 60_000);
    const named = await store.create("owner-sub", "Owner Name", now, later);
    const unnamed = await store.create("owner-sub", null, now, later);
    expect(named.displayName).toBe("Owner Name");
    expect((await store.find(named.id))?.displayName).toBe("Owner Name");
    await first.close();

    const second = createDb(url, { max: 1 });
    const { app } = serverOn(second);
    try {
      for (const [row, expected] of [
        [named, "Owner Name"],
        [unnamed, "owner-sub"],
      ] as const) {
        const me = await app.inject({
          method: "GET",
          url: "/api/me",
          headers: {
            cookie: `${SESSION_COOKIE}=${row.id}.${sign(testConfig.sessionKey, row.id)}`,
          },
        });
        expect(me.statusCode).toBe(200);
        expect(me.json()).toEqual({
          displayName: expected,
          role: "admin",
          userId: "00000000-0000-4000-8000-000000000001",
        });
      }
    } finally {
      await app.close();
      await second.close();
    }
  });
});
