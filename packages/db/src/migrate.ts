#!/usr/bin/env node
// The start-up step in brokk-core's pod: apply migrations, then set up the
// restricted accounts. Run as the database owner.
//
//   BROKK_DATABASE_URL               owner account
//   BROKK_DB_EVENT_SOURCE_PASSWORD   hex, together with the next one: create
//   BROKK_DB_HOME_PROXY_PASSWORD     or update the logins (local stacks).
//                                    Neither (Phase 9, the cluster): the
//                                    database operator owns the logins; only
//                                    their rights are set here.
import process from "node:process";
import { runMigrations } from "./migrations.js";
import { ensureRestrictedAccounts } from "./restricted-accounts.js";

const PASSWORDS = [
  "BROKK_DB_EVENT_SOURCE_PASSWORD",
  "BROKK_DB_HOME_PROXY_PASSWORD",
] as const;

async function main(): Promise<number> {
  if (!process.env.BROKK_DATABASE_URL) {
    process.stderr.write(
      "brokk-db-migrate: missing setting BROKK_DATABASE_URL\n",
    );
    return 2;
  }
  const given = PASSWORDS.filter((name) => process.env[name]);
  if (given.length === 1) {
    const missing = PASSWORDS.filter((name) => !process.env[name]);
    process.stderr.write(
      `brokk-db-migrate: missing setting ${missing.join(", ")} (give both passwords or neither)\n`,
    );
    return 2;
  }
  const url = process.env.BROKK_DATABASE_URL;
  await runMigrations(url);
  await ensureRestrictedAccounts(
    url,
    given.length === 2
      ? {
          eventSource: process.env.BROKK_DB_EVENT_SOURCE_PASSWORD as string,
          homeProxy: process.env.BROKK_DB_HOME_PROXY_PASSWORD as string,
        }
      : undefined,
  );
  process.stdout.write("brokk-db-migrate: done\n");
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    // The error class and message only: a postgres error never carries row data here.
    const name = err instanceof Error ? err.name : "Error";
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`brokk-db-migrate: failed: ${name}: ${message}\n`);
    process.exit(1);
  },
);
