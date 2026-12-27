// The harness wait in steps: a run longer than one request's limit (Node's
// fetch gives up at 300 s) is waited for again, not failed.

import { describe, expect, it } from "vitest";
import { HarnessError, waitInSteps } from "./client.js";

const abortable = (ms: number, step: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    step.addEventListener("abort", () => {
      clearTimeout(t);
      reject(step.reason);
    });
  });

describe("waitInSteps", () => {
  it("asks again when a request reaches its step without an answer", async () => {
    let calls = 0;
    // The first two requests stay open until their step ends. Counted, not
    // timed: a late timer must not change how many are needed.
    await waitInSteps(
      (step) => (++calls < 3 ? abortable(10_000, step) : Promise.resolve()),
      AbortSignal.timeout(5_000),
      50,
    );
    expect(calls).toBe(3);
  });

  it("stops with the run's own reason when the run's signal aborts", async () => {
    const run = AbortSignal.timeout(80);
    await expect(
      waitInSteps((step) => abortable(10_000, step), run, 30),
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("answers unavailable when the harness fails a request", async () => {
    await expect(
      waitInSteps(
        () => Promise.reject(new Error("socket hang up")),
        AbortSignal.timeout(5_000),
        50,
      ),
    ).rejects.toBeInstanceOf(HarnessError);
  });
});
