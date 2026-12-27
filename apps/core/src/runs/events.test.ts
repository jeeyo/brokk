// The run event bus's text so far, and GET /api/runs/{id}/events' first
// events (runEvents) for a page that subscribes mid-reply, without a
// database: the one query runEvents makes is answered by a stub.

import { afterEach, describe, expect, it } from "vitest";
import { resetClock, setClock, TestClock } from "../clock.js";
import type { RunEvent, RunStatus } from "../services.js";
import { runEvents, type ServiceDeps } from "./create-services.js";
import { RunEventBus } from "./events.js";

const RUN = "33333333-3333-4333-8333-333333333333";

afterEach(() => resetClock());

describe("RunEventBus text so far", () => {
  it("keeps the latest text until the run is done", () => {
    const bus = new RunEventBus();
    expect(bus.textOf(RUN)).toBeUndefined();
    bus.setText(RUN, "Hel");
    bus.setText(RUN, "Hello");
    expect(bus.textOf(RUN)).toBe("Hello");
    bus.emit(RUN, { type: "status", status: "succeeded" });
    expect(bus.textOf(RUN)).toBe("Hello");
    bus.emit(RUN, { type: "done" });
    expect(bus.textOf(RUN)).toBeUndefined();
  });

  it("forgets it when an attempt is set aside", () => {
    const bus = new RunEventBus();
    bus.setText(RUN, "Let me open the page");
    bus.clearText(RUN);
    expect(bus.textOf(RUN)).toBeUndefined();
  });
});

/**
 * Deps whose one query (the run's status and queued_at) answers `row`;
 * `during` runs while the query is in flight, as a worker would.
 */
function deps(
  bus: RunEventBus,
  row: { status: RunStatus; queued_at: string } | undefined,
  during: () => void = () => {},
): ServiceDeps {
  const sql = async () => {
    await Promise.resolve();
    during();
    return row ? [row] : [];
  };
  return { sql, bus } as unknown as ServiceDeps;
}

/** The events until `done`, or the first `count`. */
async function take(
  events: AsyncIterable<RunEvent>,
  count: number,
): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for await (const e of events) {
    out.push(e);
    if (e.type === "done" || out.length === count) break;
  }
  return out;
}

describe("runEvents for a page that subscribes mid-reply", () => {
  it("sends the status with the time since queued, then the text so far, then new text", async () => {
    setClock(new TestClock("2026-12-20T05:01:35Z"));
    const bus = new RunEventBus();
    bus.setText(RUN, "Here are three options: 1. Pizza");
    const abort = new AbortController();
    const events = runEvents(
      deps(bus, { status: "running", queued_at: "2026-12-20T05:00:00Z" }),
      RUN,
      abort.signal,
    );
    const first = take(events, 3);
    // Let the stream reach its wait, then the worker streams more.
    await new Promise((r) => setTimeout(r, 0));
    bus.setText(RUN, "Here are three options: 1. Pizza 2. Sushi");
    bus.emit(RUN, { type: "text", text: " 2. Sushi" });
    expect(await first).toEqual([
      { type: "status", status: "running", elapsedMs: 95_000 },
      { type: "text", text: "Here are three options: 1. Pizza" },
      { type: "text", text: " 2. Sushi" },
    ]);
    abort.abort();
  });

  it("sends text that arrives during the status query once, after the text so far", async () => {
    setClock(new TestClock("2026-12-20T05:00:10Z"));
    const bus = new RunEventBus();
    bus.setText(RUN, "Hel");
    const abort = new AbortController();
    const events = runEvents(
      deps(
        bus,
        { status: "running", queued_at: "2026-12-20T05:00:00Z" },
        () => {
          // The worker's next check lands while the row is read.
          bus.setText(RUN, "Hello");
          bus.emit(RUN, { type: "text", text: "lo" });
        },
      ),
      RUN,
      abort.signal,
    );
    const got = await take(events, 3);
    expect(got).toEqual([
      { type: "status", status: "running", elapsedMs: 10_000 },
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ]);
    const shown = got
      .flatMap((e) => (e.type === "text" ? [e.text] : []))
      .join("");
    expect(shown).toBe("Hello");
    abort.abort();
  });

  it("sends no text before anything streamed", async () => {
    setClock(new TestClock("2026-12-20T05:00:03Z"));
    const bus = new RunEventBus();
    const abort = new AbortController();
    const events = runEvents(
      deps(bus, { status: "queued", queued_at: "2026-12-20T05:00:00Z" }),
      RUN,
      abort.signal,
    );
    const first = take(events, 2);
    await new Promise((r) => setTimeout(r, 0));
    bus.emit(RUN, { type: "status", status: "running" });
    expect(await first).toEqual([
      { type: "status", status: "queued", elapsedMs: 3_000 },
      { type: "status", status: "running" },
    ]);
    abort.abort();
  });

  it("sends no text so far for a run that already ended", async () => {
    setClock(new TestClock("2026-12-20T05:00:30Z"));
    const bus = new RunEventBus();
    bus.setText(RUN, "stale");
    const events = runEvents(
      deps(bus, { status: "succeeded", queued_at: "2026-12-20T05:00:00Z" }),
      RUN,
      new AbortController().signal,
    );
    expect(await take(events, 10)).toEqual([
      { type: "status", status: "succeeded", elapsedMs: 30_000 },
      { type: "done" },
    ]);
  });
});
