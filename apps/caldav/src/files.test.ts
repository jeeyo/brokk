// Radicale's settings exist once (apps/caldav/radicale/); the local stack's
// test copies must say the same.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const read = (p: string) => readFile(join(ROOT, p), "utf8");

/** Settings lines only: no comments, no blank lines. */
const settings = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"));

describe("Radicale's files", () => {
  it("the local stack's config differs only in the password encryption", async () => {
    const real = settings(await read("apps/caldav/radicale/config"));
    const local = settings(await read("test/fakes/radicale/config"));
    expect(local).toEqual(
      real.map((l) =>
        l === "htpasswd_encryption = bcrypt"
          ? "htpasswd_encryption = plain"
          : l,
      ),
    );
  });

  it("the local stack's rights are the real ones after a c5test section", async () => {
    const real = await read("apps/caldav/radicale/rights");
    const local = await read("test/fakes/radicale/rights-local");
    expect(local.endsWith(real)).toBe(true);
    const head = local.slice(0, local.length - real.length);
    expect(settings(head)).toEqual([
      "[c5test]",
      "user: ^c5test$",
      "collection: ^c5test(/.*)?$",
      "permissions: RrWwD",
    ]);
  });

  it("the config turns the web interface off and denies deleting collections", async () => {
    const real = settings(await read("apps/caldav/radicale/config"));
    for (const line of [
      "type = from_file",
      "permit_delete_collection = False",
      "permit_overwrite_collection = False",
      "htpasswd_encryption = bcrypt",
      "level = warning",
    ]) {
      expect(real).toContain(line);
    }
    expect(real.slice(real.indexOf("[web]"))[1]).toBe("type = none");
    const rights = settings(await read("apps/caldav/radicale/rights"));
    expect(rights.filter((l) => /^permissions:.*[DO]/.test(l))).toEqual([]);
  });
});
