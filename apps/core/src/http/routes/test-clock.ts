// The browser tests' clock control (Phase 8).
// Registered only with BROKK_TEST_CLOCK=on, which no deployment
// should set (test-clock.test.ts checks it is off by default).
//
//   GET  /api/test/clock   { now }
//   POST /api/test/clock   { set: "<ISO time>" } | { advanceMs: n } | { reset: true }
//                          -> runs the timer tick, the trigger collection
//                          tick, the sandbox idle check and the waiting-run
//                          requeue once each, in that order, then { now }
//
// Owner session and, for POST, the same-origin check, as every route.

import type { FastifyInstance } from "fastify";
import type { SessionReader } from "../../auth/same-origin.js";
import type { OffsetClock } from "../../clock.js";
import { InputError, bodyOf, ok, route } from "./common.js";

export interface TestClockDeps {
  sessions: SessionReader;
  clock: OffsetClock;
  /** The scheduler's and the sandbox's checks, once each, awaited. */
  tick: () => Promise<void>;
}

/** Applies one body to the clock; throws bad_input naming the field. */
export function moveClock(clock: OffsetClock, body: unknown): void {
  const b = (body ?? {}) as Record<string, unknown>;
  const keys = Object.keys(b);
  if (keys.length !== 1) throw new InputError("bad_input", "body");
  if ("set" in b) {
    const at = typeof b["set"] === "string" ? Date.parse(b["set"]) : NaN;
    if (Number.isNaN(at)) throw new InputError("bad_input", "set");
    clock.set(at);
  } else if ("advanceMs" in b) {
    const ms = b["advanceMs"];
    if (typeof ms !== "number" || !Number.isFinite(ms))
      throw new InputError("bad_input", "advanceMs");
    clock.advance(ms);
  } else if ("reset" in b) {
    if (b["reset"] !== true) throw new InputError("bad_input", "reset");
    clock.reset();
  } else {
    throw new InputError("bad_input", "body");
  }
}

export function registerTestClockRoutes(
  app: FastifyInstance,
  deps: TestClockDeps,
): void {
  route(app, deps, "GET", "/api/test/clock", async () =>
    ok({ now: deps.clock.now().toISOString() }),
  );
  route(app, deps, "POST", "/api/test/clock", async (req) => {
    moveClock(deps.clock, bodyOf(req));
    await deps.tick();
    return ok({ now: deps.clock.now().toISOString() });
  });
}
