// Sets up a throwaway database on a real PostgreSQL 17 for the tests.
//
// BROKK_TEST_DATABASE_URL must point at a superuser on that server (for
// example the postgres:17 image's `postgres` account). The tests create an
// owner account the way the cluster does (LOGIN, CREATEROLE, not superuser),
// a fresh database it owns, and run everything as that owner.
//
// The fresh database takes the server's character settings (from initdb), so
// the server must be created the way brokk's are: --lc-ctype=C.UTF-8. The
// Thai trigram test fails otherwise; docs/agents/testing.md
// has the docker command.
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import {
  EVENT_SOURCE_ROLE,
  HOME_PROXY_ROLE,
} from "../src/restricted-accounts.js";

export const adminUrl = process.env.BROKK_TEST_DATABASE_URL ?? "";

export function hex(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}

export interface TestDatabase {
  ownerUrl: string;
  drop(): Promise<void>;
}

export async function createTestDatabase(): Promise<TestDatabase> {
  const suffix = hex(4);
  const owner = `brokk_test_owner_${suffix}`;
  const database = `brokk_test_${suffix}`;
  const ownerPassword = hex();
  const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });

  // The restricted accounts are server-wide; start each run without them.
  await dropRestrictedRoles(admin);
  await admin.unsafe(
    `create role ${owner} with login createrole password '${ownerPassword}'`,
  );
  await admin.unsafe(`create database ${database} owner ${owner}`);

  const url = new URL(adminUrl);
  url.username = owner;
  url.password = ownerPassword;
  url.pathname = `/${database}`;

  return {
    ownerUrl: url.toString(),
    async drop() {
      await admin.unsafe(`drop database if exists ${database} with (force)`);
      await dropRestrictedRoles(admin);
      await admin.unsafe(`drop role if exists ${owner}`);
      await admin.end({ timeout: 5 });
    },
  };
}

async function dropRestrictedRoles(admin: postgres.Sql): Promise<void> {
  const dbs = await admin<{ datname: string }[]>`
    select datname from pg_database where datname like 'brokk_test_%'`;
  for (const { datname } of dbs) {
    await admin.unsafe(`drop database if exists ${datname} with (force)`);
  }
  for (const role of [EVENT_SOURCE_ROLE, HOME_PROXY_ROLE]) {
    await admin.unsafe(`drop role if exists ${role}`);
  }
}

/** The SQLSTATE PostgreSQL returns for a missing privilege. */
export const INSUFFICIENT_PRIVILEGE = "42501";

export async function expectRefused(
  work: () => Promise<unknown>,
): Promise<void> {
  let code: string | undefined;
  try {
    await work();
  } catch (error) {
    code = (error as { code?: string }).code;
  }
  if (code !== INSUFFICIENT_PRIVILEGE) {
    throw new Error(
      `expected insufficient_privilege (42501), got ${code ?? "success"}`,
    );
  }
}

/** SQLSTATE for a write to a view that cannot be written to. */
export const VIEW_NOT_WRITABLE = "55000";

/**
 * For a write to a view: refused either for lack of privilege or because the
 * view cannot be written to at all. PostgreSQL reports the second first, so
 * a privilege test cannot tell them apart; the grants are checked directly
 * elsewhere.
 */
export async function expectViewWriteRefused(
  work: () => Promise<unknown>,
): Promise<void> {
  let code: string | undefined;
  try {
    await work();
  } catch (error) {
    code = (error as { code?: string }).code;
  }
  if (code !== INSUFFICIENT_PRIVILEGE && code !== VIEW_NOT_WRITABLE) {
    throw new Error(
      `expected a refused write (42501 or 55000), got ${code ?? "success"}`,
    );
  }
}
