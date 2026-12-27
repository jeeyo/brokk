// Phase 9: the restricted logins made and owned by the database operator
// (CNPG managed roles), as on the cluster. The owner of the tables has no
// right over those logins, so the start-up step must not alter them; it
// only checks they exist and grants their rights.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../src/migrations.js";
import {
  ensureRestrictedAccounts,
  EVENT_SOURCE_ROLE,
  HOME_PROXY_ROLE,
} from "../src/restricted-accounts.js";
import {
  adminUrl,
  createTestDatabase,
  hex,
  type TestDatabase,
} from "./helpers.js";

describe.skipIf(!adminUrl)("restricted logins owned by the operator", () => {
  let db: TestDatabase;
  let admin: postgres.Sql;
  let owner: postgres.Sql;

  beforeAll(async () => {
    db = await createTestDatabase();
    await runMigrations(db.ownerUrl);
    admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
    owner = postgres(db.ownerUrl, { max: 1, onnotice: () => {} });
  }, 60_000);

  afterAll(async () => {
    await owner?.end({ timeout: 5 });
    await admin?.end({ timeout: 5 });
    await db?.drop();
  });

  it("says the logins must exist when the operator has not made them", async () => {
    await expect(ensureRestrictedAccounts(db.ownerUrl)).rejects.toThrow(
      `${EVENT_SOURCE_ROLE} must exist`,
    );
  });

  it("grants the rights of logins it cannot alter, and leaves their passwords", async () => {
    for (const role of [EVENT_SOURCE_ROLE, HOME_PROXY_ROLE])
      await admin.unsafe(
        `create role ${role} with login noinherit password '${hex()}'`,
      );
    // With passwords it would alter the logins, which the owner may not do.
    await expect(
      ensureRestrictedAccounts(db.ownerUrl, {
        eventSource: hex(),
        homeProxy: hex(),
      }),
    ).rejects.toMatchObject({ code: "42501" });

    await ensureRestrictedAccounts(db.ownerUrl);
    const [rights] = await owner<
      { events: boolean; read: boolean; view: boolean }[]
    >`
      select has_table_privilege(${EVENT_SOURCE_ROLE}, 'public.events', 'INSERT') as events,
             has_table_privilege(${EVENT_SOURCE_ROLE}, 'public.events', 'SELECT') as read,
             has_table_privilege(${HOME_PROXY_ROLE}, 'public.home_proxy_access', 'SELECT') as view`;
    expect(rights).toEqual({ events: true, read: false, view: true });
  });
});
