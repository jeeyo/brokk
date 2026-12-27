// Prepares the database the way brokk-core's start-up step does: migrations,
// then the restricted accounts — skipped against an external stack, whose own
// start-up step has done it. The CalDAV sign-in runs either way: brokk-caldav
// keeps it on a tmpfs, so a recreated container starts signed out.

import { ensureRestrictedAccounts, runMigrations } from "@brokk/db";
import {
  caldavToken,
  caldavUrl,
  databaseUrl,
  external,
  radicaleOwner,
  restrictedPasswords,
} from "./env.ts";

export default async function globalSetup(): Promise<void> {
  if (!external) {
    await runMigrations(databaseUrl);
    await ensureRestrictedAccounts(databaseUrl, restrictedPasswords);
  }
  await signInCaldav();
}

/**
 * brokk-caldav keeps its sign-ins on a tmpfs, so it starts signed out. Sign
 * the first admin in with the owner's Radicale test account (its principal
 * is /owner/), as they do on the Integrations page. FreshRSS's sign-in is
 * the web form, in CUJ 9.
 */
/** The first admin's user id (FIRST_ACCOUNT in @brokk/integration-api). */
const FIRST_ACCOUNT = "00000000-0000-4000-8000-000000000001";

async function signInCaldav(): Promise<void> {
  const res = await fetch(`${caldavUrl}/v1/accounts/${FIRST_ACCOUNT}/login`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${caldavToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      ...radicaleOwner,
      replace: true,
    }),
  });
  const state = res.ok ? ((await res.json()) as { state?: string }).state : "";
  if (state !== "logged_in")
    throw new Error(
      `brokk-caldav sign-in failed (${res.status} ${state}); is docker-compose.dev.yaml's brokk-caldav up and rebuilt?`,
    );
}
