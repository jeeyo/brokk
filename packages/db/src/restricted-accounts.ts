// The two restricted database accounts: their rights, and (with passwords)
// the logins themselves. Run after the migrations, as the database owner.
// Safe to run again: it rebuilds the grants each time, so a right removed
// here is removed there.
//
// With passwords (local stacks and tests) it creates or updates the logins,
// which needs CREATEROLE and, on PostgreSQL 16 and later, ADMIN on an
// existing login. Without (the cluster, Phase 9): the database operator
// owns the logins and their passwords (CNPG managed roles), and this only
// checks that they exist and grants their rights; the owner of the tables
// may grant those without any right over the logins.
//
//   brokk_event_source  INSERT on events and heartbeats, USAGE on their id
//                       sequences. No SELECT, UPDATE or DELETE anywhere.
//   brokk_home_proxy    SELECT on the view home_proxy_access (Phase 7), and
//                       USAGE on schema public to reach it. Nothing else.
import postgres from "postgres";

export const EVENT_SOURCE_ROLE = "brokk_event_source";
export const HOME_PROXY_ROLE = "brokk_home_proxy";

export interface RestrictedAccountPasswords {
  /** Hex, at least 32 characters. */
  eventSource: string;
  /** Hex, at least 32 characters. */
  homeProxy: string;
}

const HEX = /^[0-9a-fA-F]{32,}$/;

/** The owner URL with the user and password replaced. */
export function roleUrl(
  ownerUrl: string,
  role: string,
  password: string,
): string {
  const url = new URL(ownerUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

export async function ensureRestrictedAccounts(
  url: string,
  passwords?: RestrictedAccountPasswords,
): Promise<void> {
  // Passwords go into DDL, which takes no parameters. Hex only, so they
  // cannot break out of the literal.
  for (const [name, value] of Object.entries(passwords ?? {})) {
    if (!HEX.test(value)) {
      throw new Error(
        `restricted account password "${name}" must be hex, at least 32 characters`,
      );
    }
  }

  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql.begin(async (tx) => {
      if (passwords) {
        await upsertRole(tx, EVENT_SOURCE_ROLE, passwords.eventSource);
        await upsertRole(tx, HOME_PROXY_ROLE, passwords.homeProxy);
      } else {
        for (const role of [EVENT_SOURCE_ROLE, HOME_PROXY_ROLE]) {
          const [found] =
            await tx`select 1 from pg_roles where rolname = ${role}`;
          if (!found) {
            throw new Error(
              `${role} must exist: the database operator creates it (or give its password to create it here)`,
            );
          }
        }
      }

      const [{ db } = { db: "" }] = await tx<
        { db: string }[]
      >`select current_database() as db`;
      const [seqs] = await tx<
        { events: string | null; heartbeats: string | null }[]
      >`
        select pg_get_serial_sequence('public.events', 'seq') as events,
               pg_get_serial_sequence('public.heartbeats', 'id') as heartbeats`;
      if (!seqs?.events || !seqs.heartbeats) {
        throw new Error(
          "events and heartbeats must exist: run the migrations first",
        );
      }

      for (const role of [EVENT_SOURCE_ROLE, HOME_PROXY_ROLE]) {
        // Start from nothing, so running again never leaves an old right.
        await tx.unsafe(
          `revoke all on all tables in schema public from ${role}`,
        );
        await tx.unsafe(
          `revoke all on all sequences in schema public from ${role}`,
        );
        await tx.unsafe(
          `revoke all on all functions in schema public from ${role}`,
        );
        await tx.unsafe(`revoke all on schema public from ${role}`);
        await tx.unsafe(`revoke all on schema drizzle from ${role}`);
        await tx.unsafe(`grant connect on database ${ident(db)} to ${role}`);
      }

      await tx.unsafe(`grant usage on schema public to ${EVENT_SOURCE_ROLE}`);
      await tx.unsafe(
        `grant insert on table public.events, public.heartbeats to ${EVENT_SOURCE_ROLE}`,
      );
      // pg_get_serial_sequence returns an already quoted, qualified name.
      await tx.unsafe(
        `grant usage on sequence ${seqs.events}, ${seqs.heartbeats} to ${EVENT_SOURCE_ROLE}`,
      );

      // Phase 7: the internal proxy reads one view. The view runs with its
      // owner's rights, so no right on sandboxes or bots is needed.
      const [view] = await tx<{ ok: boolean }[]>`
        select to_regclass('public.home_proxy_access') is not null as ok`;
      if (!view?.ok) {
        throw new Error(
          "home_proxy_access must exist: run the migrations first",
        );
      }
      await tx.unsafe(`grant usage on schema public to ${HOME_PROXY_ROLE}`);
      await tx.unsafe(
        `grant select on table public.home_proxy_access to ${HOME_PROXY_ROLE}`,
      );
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function upsertRole(
  tx: postgres.TransactionSql,
  role: string,
  password: string,
): Promise<void> {
  const [existing] = await tx`select 1 from pg_roles where rolname = ${role}`;
  // Only LOGIN, INHERIT and the password are named: PostgreSQL 16 and later
  // refuse a non-superuser that names SUPERUSER, CREATEDB, REPLICATION or
  // BYPASSRLS in ALTER ROLE, even to turn them off. CREATE ROLE leaves all
  // of them off by default.
  const verb = existing ? "alter" : "create";
  await tx.unsafe(
    `${verb} role ${role} with login noinherit password '${password}'`,
  );
}

function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
