import { describe, expect, it } from "vitest";
import { checkGrant, GrantError, memoryGrantReader } from "./grants.js";

const BOT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

describe("checkGrant", () => {
  const reader = memoryGrantReader({
    [BOT]: { line: ["events", "read"] },
    [OTHER]: { line: ["events"] },
  });

  it("passes when the bot holds the capability", async () => {
    await expect(checkGrant(reader, BOT, "line", "read")).resolves.toBe(
      undefined,
    );
  });

  it("refuses a bot without the capability", async () => {
    await expect(
      checkGrant(reader, OTHER, "line", "read"),
    ).rejects.toBeInstanceOf(GrantError);
  });

  it("refuses a bot with no grant on the integration", async () => {
    await expect(
      checkGrant(reader, BOT, "caldav", "read"),
    ).rejects.toBeInstanceOf(GrantError);
  });

  it("refuses an unknown bot", async () => {
    await expect(
      checkGrant(reader, "nobody", "line", "read"),
    ).rejects.toBeInstanceOf(GrantError);
  });
});
