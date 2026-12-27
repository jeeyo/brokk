// LINE check-ins as brokk-core asks for them: before a run of a bot that
// holds anything on LINE, shared by runs close together, and a failure
// does not stop the read.

import { afterEach, describe, expect, it, vi } from "vitest";
import { resetClock, setClock, TestClock } from "../clock.js";
import { CHECK_IN_FRESH_MS, LineQueries } from "./line-queries.js";

const grants = {
  capabilities: async (botId: string) =>
    botId === "with-line" ? ["read"] : undefined,
};

const A = "00000000-0000-4000-8000-000000000001";
/** Every bot is the first admin's (the only query is the bot's user). */
const sql = (async () => [{ user_id: A }]) as never;

function queries(checkIn: (account: string) => Promise<unknown>) {
  return new LineQueries({ sql, grants, checkIn });
}

afterEach(() => resetClock());

describe("LINE check-ins", () => {
  it("checks in only for a bot holding LINE, and once for runs close together", async () => {
    const clock = new TestClock(new Date("2026-11-23T08:00:00Z"));
    setClock(clock);
    const checkIn = vi.fn(async () => ({ stored: 1 }));
    const q = queries(checkIn);
    await q.checkInFor("no-line");
    expect(checkIn).not.toHaveBeenCalled();
    // Two at once share one check-in.
    await Promise.all([q.checkInFor("with-line"), q.checkInFor("with-line")]);
    expect(checkIn).toHaveBeenCalledTimes(1);
    clock.advance(CHECK_IN_FRESH_MS - 1);
    await q.checkInFor("with-line");
    expect(checkIn).toHaveBeenCalledTimes(1);
    clock.advance(2);
    await q.checkInFor("with-line");
    expect(checkIn).toHaveBeenCalledTimes(2);
  });

  it("goes on after a failed check-in, and tries again next time", async () => {
    setClock(new TestClock(new Date("2026-11-23T08:00:00Z")));
    const checkIn = vi
      .fn<(account: string) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue({ stored: 0 });
    const q = queries(checkIn);
    await expect(q.checkIn(A)).resolves.toBeUndefined();
    await q.checkIn(A);
    expect(checkIn).toHaveBeenCalledTimes(2);
  });
});
