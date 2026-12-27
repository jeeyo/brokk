// Each account's directory, and the one-time move of a pre-Phase 11 sign-in
// to the first admin's account.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FIRST_ACCOUNT,
  accountDir,
  ensureAccountDir,
  isAccount,
  listAccounts,
  migrateLegacyState,
  removeAccountDir,
} from "../src/index.js";

const OTHER = "11111111-1111-4111-8111-111111111111";
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "accounts-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("accounts", () => {
  it("takes only a lower-case uuid, so no path escapes the state volume", () => {
    expect(isAccount(FIRST_ACCOUNT)).toBe(true);
    for (const bad of [
      "..",
      "../x",
      "owner",
      "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
      "",
    ])
      expect(() => accountDir(dir, bad)).toThrow();
  });

  it("makes each account's directory mode 700, lists and removes them", async () => {
    const d = await ensureAccountDir(dir, OTHER);
    expect((await stat(d)).mode & 0o777).toBe(0o700);
    await ensureAccountDir(dir, FIRST_ACCOUNT);
    expect((await listAccounts(dir)).sort()).toEqual([FIRST_ACCOUNT, OTHER]);
    await removeAccountDir(dir, OTHER);
    expect(await listAccounts(dir)).toEqual([FIRST_ACCOUNT]);
  });

  it("lists nothing before any account signs in", async () => {
    expect(await listAccounts(dir)).toEqual([]);
  });

  it("moves the old sign-in to the first admin's account, once", async () => {
    await writeFile(join(dir, "login.json"), '{"user":"u","password":"p"}');
    expect(await migrateLegacyState(dir, ["login.json", "sync.json"])).toEqual([
      "login.json",
    ]);
    expect(existsSync(join(dir, "login.json"))).toBe(false);
    expect(
      await readFile(
        join(accountDir(dir, FIRST_ACCOUNT), "login.json"),
        "utf8",
      ),
    ).toContain('"user":"u"');
    expect(await migrateLegacyState(dir, ["login.json"])).toEqual([]);
  });

  it("never overwrites an account's file with an old one", async () => {
    const d = await ensureAccountDir(dir, FIRST_ACCOUNT);
    await writeFile(join(d, "login.json"), "new");
    await writeFile(join(dir, "login.json"), "old");
    expect(await migrateLegacyState(dir, ["login.json"])).toEqual([]);
    expect(await readFile(join(d, "login.json"), "utf8")).toBe("new");
  });
});
