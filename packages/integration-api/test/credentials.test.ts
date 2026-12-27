import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CREDENTIALS_FILE, CredentialFile } from "../src/index.js";

describe("CredentialFile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "brokk-cred-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("saves owner-only, reads back, and clears", async () => {
    const f = new CredentialFile(dir);
    expect(await f.read()).toBeUndefined();
    await f.save({ user: "owner", password: "key" });
    expect(await f.read()).toEqual({ user: "owner", password: "key" });
    expect((await stat(join(dir, CREDENTIALS_FILE))).mode & 0o777).toBe(0o600);
    await f.clear();
    expect(await f.read()).toBeUndefined();
  });

  it("treats a broken file as no credentials", async () => {
    await writeFile(join(dir, CREDENTIALS_FILE), "{nope");
    expect(await new CredentialFile(dir).read()).toBeUndefined();
  });
});
