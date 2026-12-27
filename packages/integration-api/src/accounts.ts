// Phase 11: an integration holds one sign-in per brokk user, called an
// account (the user's id; the integration never learns a name). Each
// account's files live in their own directory on the state volume:
//
//   <stateDir>/accounts/<account>/    mode 700
//
// Signing out removes that directory. Before Phase 11 the one sign-in's
// files sat directly in <stateDir>; migrateLegacyState moves them, once, to
// the first admin's account.

import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

/** An account is a brokk user id: a uuid, in lower case. */
export const ACCOUNT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isAccount(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_PATTERN.test(value);
}

/**
 * The first admin's user id (migration 0013), which owns every sign-in made
 * before Phase 11. The same value as FIRST_ADMIN_ID in brokk-core.
 */
export const FIRST_ACCOUNT = "00000000-0000-4000-8000-000000000001";

export const ACCOUNTS_DIR = "accounts";

/** The account's directory. Throws for an account that is not a uuid, so a path can never escape. */
export function accountDir(stateDir: string, account: string): string {
  if (!isAccount(account)) throw new Error("account must be a uuid");
  return join(stateDir, ACCOUNTS_DIR, account);
}

/** Makes the account's directory (mode 700) and returns it. */
export async function ensureAccountDir(
  stateDir: string,
  account: string,
): Promise<string> {
  const dir = accountDir(stateDir, account);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Removes the account's directory and everything in it. */
export async function removeAccountDir(
  stateDir: string,
  account: string,
): Promise<void> {
  await rm(accountDir(stateDir, account), { recursive: true, force: true });
}

/** Every account with a directory, in no particular order. */
export async function listAccounts(stateDir: string): Promise<string[]> {
  try {
    const entries = await readdir(join(stateDir, ACCOUNTS_DIR), {
      withFileTypes: true,
    });
    return entries
      .filter((e) => e.isDirectory() && isAccount(e.name))
      .map((e) => e.name);
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Moves the named files (or directories) from directly under `stateDir` into
 * the first admin's account directory. Each one is moved only when it exists
 * and the account has none of that name yet, so running it again does
 * nothing. Returns the names it moved.
 */
export async function migrateLegacyState(
  stateDir: string,
  names: readonly string[],
): Promise<string[]> {
  const moved: string[] = [];
  for (const name of names) {
    const from = join(stateDir, name);
    if (!existsSync(from)) continue;
    const dir = await ensureAccountDir(stateDir, FIRST_ACCOUNT);
    const to = join(dir, name);
    if (existsSync(to)) continue;
    await rename(from, to);
    moved.push(name);
  }
  return moved;
}
