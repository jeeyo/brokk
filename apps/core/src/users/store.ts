// Phase 11: users, their logins and invites (packages/db/src/schema/users.ts).
//
// The first admin is today's single owner (migration 0013); at each start
// brokk-core gives them the user name, display name and login the
// deployment names (BROKK_OWNER_*), so the owner's sign-in keeps working.
// Other users arrive only by invite: a one-use link (kept as its SHA-256)
// the admin makes, valid 7 days. Passwords are scrypt hashes, never logged.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Sql } from "postgres";
import { hashPassword } from "../auth/password.js";
import type { SessionUser } from "../auth/session.js";
import { now } from "../clock.js";
import type { Q } from "../runs/sql.js";
import { ServiceError } from "../services.js";

export const FIRST_ADMIN_ID = "00000000-0000-4000-8000-000000000001";
export const INVITE_DAYS = 7;
/** Lower-case letters, digits, . _ - ; 2 to 32 characters. */
export const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const DISPLAY_NAME_MAX = 60;
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;

export interface UserView {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
  status: "active" | "disabled";
  createdAt: string;
  /** Usage at a glance (the Users page). */
  bots: number;
  runsToday: number;
  /** Step 2: the internal hostnames opened to them; null for the admin (any). */
  internalHosts: string[] | null;
}

export interface LoginFound {
  user: SessionUser;
  displayName: string;
  /** `password` logins only. */
  hash?: string;
}

/** Where sign-in looks users up. */
export interface LoginDirectory {
  password(username: string): Promise<LoginFound | undefined>;
  oidc(subject: string): Promise<LoginFound | undefined>;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  role: "admin" | "user";
  status: "active" | "disabled";
  created_at: string | Date;
}

const iso = (v: string | Date) => new Date(v).toISOString();

export function dbLoginDirectory(sql: Sql): LoginDirectory {
  const find = async (kind: "password" | "oidc", subject: string) => {
    const rows = await sql<(UserRow & { password_hash: string | null })[]>`
      select u.*, l.password_hash from user_logins l
      join users u on u.id = l.user_id
      where l.kind = ${kind} and l.subject = ${subject} and u.status = 'active'`;
    const r = rows[0];
    if (!r) return undefined;
    return {
      user: { id: r.id, role: r.role },
      displayName: r.display_name,
      ...(r.password_hash ? { hash: r.password_hash } : {}),
    };
  };
  return {
    password: (username) => find("password", username.toLowerCase()),
    oidc: (subject) => find("oidc", subject),
  };
}

/**
 * At start: the first admin takes the deployment's owner settings. The
 * password login is kept equal to BROKK_OWNER_USERNAME and its hash (so
 * the owner changes their password where they always did); the OIDC login
 * to BROKK_OWNER_SUBJECT.
 */
export async function ensureFirstAdmin(
  sql: Sql,
  owner: {
    password?: { username: string; hash: string } | undefined;
    oidcSubject?: string | undefined;
    displayName?: string | undefined;
  },
): Promise<void> {
  await sql.begin(async (tx) => {
    const username = owner.password?.username.toLowerCase();
    if (username && USERNAME.test(username)) {
      await tx`update users set username = ${username}
        where id = ${FIRST_ADMIN_ID} and username <> ${username}
          and not exists (select 1 from users where username = ${username})`;
    }
    if (owner.displayName)
      await tx`update users set display_name = ${owner.displayName.slice(0, DISPLAY_NAME_MAX)}
        where id = ${FIRST_ADMIN_ID}`;
    if (owner.password) {
      await tx`delete from user_logins where user_id = ${FIRST_ADMIN_ID} and kind = 'password'`;
      await tx`insert into user_logins (user_id, kind, subject, password_hash)
        values (${FIRST_ADMIN_ID}, 'password', ${owner.password.username.toLowerCase()}, ${owner.password.hash})
        on conflict (kind, subject) do nothing`;
    }
    if (owner.oidcSubject) {
      await tx`delete from user_logins where user_id = ${FIRST_ADMIN_ID} and kind = 'oidc'`;
      await tx`insert into user_logins (user_id, kind, subject)
        values (${FIRST_ADMIN_ID}, 'oidc', ${owner.oidcSubject})
        on conflict (kind, subject) do nothing`;
    }
  });
}

/** The name bots use for a user (prompts' "the owner is called …"). */
export async function displayNameOf(
  sql: Q,
  userId: string,
): Promise<string | undefined> {
  const [r] = await sql<{ display_name: string }[]>`
    select display_name from users where id = ${userId}`;
  return r?.display_name;
}

/** A bot's user, for a run (prompts, pushes, limits). */
export async function userOfBot(
  sql: Sql,
  botId: string,
): Promise<
  { id: string; displayName: string; role: "admin" | "user" } | undefined
> {
  const [r] = await sql<
    { id: string; display_name: string; role: "admin" | "user" }[]
  >`
    select u.id, u.display_name, u.role from bots b join users u on u.id = b.user_id
    where b.id = ${botId}`;
  return r
    ? { id: r.id, displayName: r.display_name, role: r.role }
    : undefined;
}

// ---------------------------------------------------------------- invites

const tokenHash = (token: string) =>
  createHash("sha256").update(token, "utf8").digest();

export interface InviteView {
  id: string;
  expiresAt: string;
  createdAt: string;
}

/** A new invite: the token is returned once and kept only as its hash. */
export async function createInvite(
  sql: Sql,
  createdBy: string,
): Promise<InviteView & { token: string }> {
  const token = randomBytes(24).toString("base64url");
  const at = now();
  const expires = new Date(at.getTime() + INVITE_DAYS * 86_400_000);
  const [r] = await sql<{ id: string }[]>`
    insert into invites (token_hash, created_by, expires_at, created_at)
    values (${tokenHash(token)}, ${createdBy}, ${expires.toISOString()}::timestamptz, ${at.toISOString()}::timestamptz)
    returning id`;
  if (!r) throw new Error("invite insert returned nothing");
  return {
    id: r.id,
    token,
    expiresAt: expires.toISOString(),
    createdAt: at.toISOString(),
  };
}

export async function pendingInvites(sql: Sql): Promise<InviteView[]> {
  const rows = await sql<
    { id: string; expires_at: string | Date; created_at: string | Date }[]
  >`
    select id, expires_at, created_at from invites
    where used_at is null and expires_at > ${now().toISOString()}::timestamptz
    order by created_at desc`;
  return rows.map((r) => ({
    id: r.id,
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
  }));
}

export async function revokeInvite(sql: Sql, id: string): Promise<void> {
  const rows = await sql`
    delete from invites where id = ${id} and used_at is null returning id`;
  if (rows.length === 0) throw new ServiceError("not_found");
}

/** The open invite a token names, or undefined (used, expired or unknown). */
export async function openInvite(
  sql: Sql,
  token: string,
): Promise<{ id: string } | undefined> {
  if (typeof token !== "string" || token.length < 20 || token.length > 100)
    return undefined;
  const hash = tokenHash(token);
  const [r] = await sql<{ id: string; token_hash: Buffer }[]>`
    select id, token_hash from invites
    where token_hash = ${hash} and used_at is null
      and expires_at > ${now().toISOString()}::timestamptz`;
  if (!r || !timingSafeEqual(r.token_hash, hash)) return undefined;
  return { id: r.id };
}

/**
 * Accepts an invite: the new user (role `user`) and their login, the invite
 * marked used, all in one transaction. A taken user name answers conflict.
 */
export async function acceptInvite(
  sql: Sql,
  token: string,
  input: {
    username: unknown;
    displayName: unknown;
    password?: unknown;
    oidcSubject?: string;
  },
): Promise<LoginFound> {
  const username =
    typeof input.username === "string"
      ? input.username.trim().toLowerCase()
      : "";
  if (!USERNAME.test(username)) throw new ServiceError("bad_input", "username");
  const displayName =
    typeof input.displayName === "string" ? input.displayName.trim() : "";
  if (!displayName || displayName.length > DISPLAY_NAME_MAX)
    throw new ServiceError("bad_input", "displayName");
  let hash: string | undefined;
  if (input.oidcSubject === undefined) {
    const pw = input.password;
    if (
      typeof pw !== "string" ||
      pw.length < PASSWORD_MIN ||
      pw.length > PASSWORD_MAX
    )
      throw new ServiceError("bad_input", "password");
    hash = await hashPassword(pw);
  }
  return sql.begin(async (tx) => {
    const invite = await openInvite(tx as unknown as Sql, token);
    if (!invite) throw new ServiceError("not_found");
    const taken = await tx`select 1 from users where username = ${username}`;
    if (taken.length) throw new ServiceError("conflict", "username");
    const [u] = await tx<{ id: string }[]>`
      insert into users (username, display_name, role)
      values (${username}, ${displayName}, 'user') returning id`;
    if (!u) throw new Error("user insert returned nothing");
    await tx`insert into user_logins (user_id, kind, subject, password_hash)
      values (${u.id}, ${input.oidcSubject === undefined ? "password" : "oidc"},
        ${input.oidcSubject ?? username}, ${hash ?? null})`;
    await tx`update invites set used_by = ${u.id}, used_at = ${now().toISOString()}::timestamptz
      where id = ${invite.id}`;
    return { user: { id: u.id, role: "user" as const }, displayName };
  });
}

// ---------------------------------------------------------------- users

export async function listUsers(sql: Sql): Promise<UserView[]> {
  const since = new Date(now());
  since.setHours(0, 0, 0, 0);
  const rows = await sql<
    (UserRow & { bots: number; runs_today: number; internal_hosts: string[] })[]
  >`
    select u.*,
      (select count(*)::int from bots b where b.user_id = u.id) as bots,
      (select count(*)::int from runs r join bots b on b.id = r.bot_id
        where b.user_id = u.id and r.queued_at >= ${since.toISOString()}::timestamptz) as runs_today,
      array(select h.hostname from user_home_hosts h where h.user_id = u.id
        order by h.hostname) as internal_hosts
    from users u order by u.role, u.created_at`;
  return rows.map((r) => ({
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    role: r.role,
    status: r.status,
    createdAt: iso(r.created_at),
    bots: r.bots,
    runsToday: r.runs_today,
    internalHosts: r.role === "admin" ? null : r.internal_hosts,
  }));
}

/** The admin changes a user: display name, active or disabled. Not their own role or status. */
export async function patchUser(
  sql: Sql,
  actor: SessionUser,
  id: string,
  body: unknown,
): Promise<void> {
  const b = (body ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(b))
    if (k !== "displayName" && k !== "status")
      throw new ServiceError("bad_input", k);
  const [u] = await sql<UserRow[]>`select * from users where id = ${id}`;
  if (!u) throw new ServiceError("not_found");
  if (b["status"] !== undefined) {
    if (b["status"] !== "active" && b["status"] !== "disabled")
      throw new ServiceError("bad_input", "status");
    if (id === actor.id) throw new ServiceError("forbidden");
    await sql`update users set status = ${b["status"]} where id = ${id}`;
    if (b["status"] === "disabled")
      await sql`delete from sessions where user_id = ${id}`;
  }
  if (b["displayName"] !== undefined) {
    const n =
      typeof b["displayName"] === "string" ? b["displayName"].trim() : "";
    if (!n || n.length > DISPLAY_NAME_MAX)
      throw new ServiceError("bad_input", "displayName");
    await sql`update users set display_name = ${n} where id = ${id}`;
  }
}

/**
 * Deletes a user and everything of theirs (bots cascade). Not oneself, not
 * an admin. Phase 11 step 4: their events and heartbeats (account = their
 * id, with no foreign key) go in the same transaction.
 */
export async function deleteUser(
  sql: Sql,
  actor: SessionUser,
  id: string,
): Promise<void> {
  if (id === actor.id) throw new ServiceError("forbidden");
  await sql.begin(async (tx) => {
    const rows = await tx`
      delete from users where id = ${id} and role <> 'admin' returning id`;
    if (rows.length === 0) throw new ServiceError("not_found");
    await tx`delete from events where account = ${id}`;
    await tx`delete from heartbeats where account = ${id}`;
  });
}

// ------------------------------------------------------- internal allowlist

/**
 * Step 2: the internal hostnames a user's bots may list, or null for the
 * admin (any hostname under the internal domain).
 */
export async function internalHostsOf(
  sql: Sql,
  userId: string,
): Promise<string[] | null> {
  const [u] = await sql<{ role: string }[]>`
    select role from users where id = ${userId}`;
  if (!u) throw new ServiceError("not_found");
  if (u.role === "admin") return null;
  const rows = await sql<{ hostname: string }[]>`
    select hostname from user_home_hosts where user_id = ${userId}
    order by hostname`;
  return rows.map((r) => r.hostname);
}

/**
 * The admin sets a user's allowlist (the whole list, checked as a bot's
 * list is). A hostname taken off is taken off that user's bots at once; the
 * proxy's view would ignore it anyway.
 */
export async function setInternalHosts(
  sql: Sql,
  userId: string,
  hostnames: string[],
): Promise<string[]> {
  const [u] = await sql<{ role: string }[]>`
    select role from users where id = ${userId}`;
  if (!u) throw new ServiceError("not_found");
  // The admin's own bots may list any internal hostname.
  if (u.role === "admin") throw new ServiceError("bad_input", "user");
  await sql.begin(async (tx) => {
    await tx`delete from user_home_hosts where user_id = ${userId}`;
    for (const h of hostnames)
      await tx`insert into user_home_hosts (user_id, hostname) values (${userId}, ${h})`;
    await tx`
      update bots set home_access = array(
          select h from unnest(home_access) as h where h = any(${hostnames}::text[])),
        updated_at = now()
      where user_id = ${userId}
        and not (home_access <@ ${hostnames}::text[])`;
  });
  return [...hostnames].sort();
}
