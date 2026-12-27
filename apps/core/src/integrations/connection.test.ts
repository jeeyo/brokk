import { afterEach, describe, expect, it } from "vitest";
import { resetClock, setClock, TestClock } from "../clock.js";
import {
  currentState,
  disconnectedPeriods,
  periodsFromHeartbeats,
  type HeartbeatReader,
} from "./connection.js";

const T0 = Date.parse("2026-11-17T00:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

const A = "00000000-0000-4000-8000-000000000001";
const B = "11111111-1111-4111-8111-111111111111";

/** Heartbeats at the given minutes after T0, for account A (and others). */
function reader(
  minutes: number[],
  others: Record<string, number[]> = {},
): HeartbeatReader {
  const of = (account: string) =>
    (account === A ? minutes : (others[account] ?? []))
      .map(at)
      .sort((a, b) => a.getTime() - b.getTime());
  return {
    async between(_i, account, from, to) {
      return of(account).filter(
        (t) => t.getTime() >= from.getTime() && t.getTime() <= to.getTime(),
      );
    },
    async latestAtOrBefore(_i, account, when) {
      return of(account)
        .filter((t) => t.getTime() <= when.getTime())
        .at(-1);
    },
    async latestPerAccount(_i, when) {
      const out = new Map<string, Date>();
      for (const account of [A, ...Object.keys(others)]) {
        const last = of(account)
          .filter((t) => t.getTime() <= when.getTime())
          .at(-1);
        if (last) out.set(account, last);
      }
      return out;
    },
  };
}

afterEach(() => resetClock());

describe("disconnectedPeriods", () => {
  it("reports nothing while a heartbeat arrives every minute", async () => {
    const r = reader([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await disconnectedPeriods(r, "line", A, at(1), at(10))).toEqual([]);
  });

  it("reports one period of three minutes when heartbeats stop for three minutes", async () => {
    // Rows at 0..5 then 8..10: the gap 5 -> 8 is three minutes.
    const r = reader([0, 1, 2, 3, 4, 5, 8, 9, 10]);
    const periods = await disconnectedPeriods(r, "line", A, at(1), at(10));
    expect(periods).toEqual([
      { from: at(5), to: at(8), ongoing: false, neverConnected: false },
    ]);
    const p = periods[0];
    expect(p && p.to.getTime() - p.from.getTime()).toBe(180_000);
  });

  it("does not count a gap of exactly two minutes", async () => {
    const r = reader([0, 2, 4]);
    expect(await disconnectedPeriods(r, "line", A, at(0), at(4))).toEqual([]);
  });

  it("marks a period that reaches the end of the window as ongoing", async () => {
    const r = reader([0, 1, 2]);
    expect(await disconnectedPeriods(r, "line", A, at(0), at(10))).toEqual([
      { from: at(2), to: at(10), ongoing: true, neverConnected: false },
    ]);
  });

  it("sees a gap that began before the window, from rows read two minutes early", async () => {
    // Window 3..10; the row at 1 is inside the two-minute look-back.
    const r = reader([1, 6, 7, 8, 9, 10]);
    expect(await disconnectedPeriods(r, "line", A, at(3), at(10))).toEqual([
      { from: at(1), to: at(6), ongoing: false, neverConnected: false },
    ]);
  });

  it("uses the latest heartbeat before the look-back when the window has none", async () => {
    const r = reader([0]);
    expect(await disconnectedPeriods(r, "line", A, at(60), at(70))).toEqual([
      { from: at(0), to: at(70), ongoing: true, neverConnected: false },
    ]);
  });

  it("marks the whole window as never connected with no heartbeat before its end", async () => {
    const r = reader([20]);
    expect(await disconnectedPeriods(r, "line", A, at(0), at(10))).toEqual([
      { from: at(0), to: at(10), ongoing: true, neverConnected: true },
    ]);
  });

  it("ignores rows after the end of the window", () => {
    expect(
      periodsFromHeartbeats([at(1), at(9)], undefined, at(0), at(5)),
    ).toEqual([
      { from: at(1), to: at(5), ongoing: true, neverConnected: false },
    ]);
  });
});

describe("currentState", () => {
  it("is connected when the latest heartbeat is within two minutes", async () => {
    setClock(new TestClock(at(12)));
    expect(await currentState(reader([0, 10]), "line", A)).toEqual({
      state: "connected",
      lastHeartbeatAt: at(10),
    });
  });

  it("is disconnected since the latest heartbeat after more than two minutes", async () => {
    const clock = new TestClock(at(12));
    setClock(clock);
    clock.advance(1);
    expect(await currentState(reader([0, 10]), "line", A)).toEqual({
      state: "disconnected",
      lastHeartbeatAt: at(10),
      since: at(10),
    });
  });

  it("counts only the account's own heartbeats (Phase 11)", async () => {
    setClock(new TestClock(at(12)));
    const r = reader([], { [B]: [10, 11] });
    expect(await currentState(r, "line", A)).toEqual({
      state: "never_connected",
    });
    expect((await currentState(r, "line", B)).state).toBe("connected");
  });

  it("is never connected with no heartbeat", async () => {
    setClock(new TestClock(at(12)));
    expect(await currentState(reader([]), "line", A)).toEqual({
      state: "never_connected",
    });
  });
});
