// Phase 7's metrics (addendum, "Telemetry"), from the same meter as
// instruments.ts:
//
//   brokk.sandbox.starts               counter, sandbox.cause, outcome (ready, failed)
//   brokk.sandbox.start.duration       histogram in s, sandbox.cause
//   brokk.sandbox.running              gauge, sandbox.status (starting, ready)
//   brokk.sandbox.stops                counter, sandbox.stop_reason
//   brokk.sandbox.views.open           gauge
//   brokk.sandbox.view.duration        histogram in s
//   brokk.sandbox.waiting_runs         gauge
//   brokk.opensandbox.calls            counter, opensandbox.op, outcome
//   brokk.opensandbox.call.duration    histogram in ms, opensandbox.op
//
// No URL, query, command, page text, output, token or password is ever an
// attribute.

import { getMeter, startAtZero } from "@brokk/telemetry";

export type SandboxCause = "run" | "view";

export interface SandboxGauges {
  running(): Promise<{ status: string; count: number }[]>;
  waitingRuns(): Promise<number>;
  viewsOpen(): number;
}

export interface SandboxInstruments {
  started(
    cause: SandboxCause,
    outcome: "ready" | "failed",
    seconds: number,
  ): void;
  stopped(reason: string): void;
  viewClosed(seconds: number): void;
  backendCall(op: string, outcome: "ok" | "error", ms: number): void;
  /** Where the gauges read from (the manager sets it). */
  readGaugesWith(g: SandboxGauges): void;
}

export function createSandboxInstruments(): SandboxInstruments {
  const meter = getMeter("brokk-core");
  const starts = meter.createCounter("brokk.sandbox.starts", {
    description: "Sandbox starts, by cause and outcome",
  });
  startAtZero(
    starts,
    ["run", "view"].flatMap((cause) =>
      ["ready", "failed"].map((outcome) => ({
        "sandbox.cause": cause,
        outcome,
      })),
    ),
  );
  const startDuration = meter.createHistogram("brokk.sandbox.start.duration", {
    description: "Time from a sandbox start to ready or failed",
    unit: "s",
  });
  const stops = meter.createCounter("brokk.sandbox.stops", {
    description: "Sandbox stops, by reason",
  });
  const viewDuration = meter.createHistogram("brokk.sandbox.view.duration", {
    description: "How long a remote view stayed open",
    unit: "s",
  });
  const calls = meter.createCounter("brokk.opensandbox.calls", {
    description: "Calls to the sandbox system, by operation and outcome",
  });
  const callDuration = meter.createHistogram(
    "brokk.opensandbox.call.duration",
    { description: "Duration of calls to the sandbox system", unit: "ms" },
  );
  const running = meter.createObservableGauge("brokk.sandbox.running", {
    description: "Sandboxes starting or ready",
  });
  const views = meter.createObservableGauge("brokk.sandbox.views.open", {
    description: "Remote views open",
  });
  const waiting = meter.createObservableGauge("brokk.sandbox.waiting_runs", {
    description: "Runs waiting for a sandbox",
  });

  let gauges: SandboxGauges | undefined;
  running.addCallback(async (result) => {
    if (!gauges) return;
    try {
      for (const r of await gauges.running())
        result.observe(r.count, { "sandbox.status": r.status });
    } catch {
      // The database is not answering; nothing this time.
    }
  });
  views.addCallback((result) => {
    if (gauges) result.observe(gauges.viewsOpen());
  });
  waiting.addCallback(async (result) => {
    if (!gauges) return;
    try {
      result.observe(await gauges.waitingRuns());
    } catch {
      // As above.
    }
  });

  return {
    started(cause, outcome, seconds) {
      starts.add(1, { "sandbox.cause": cause, outcome });
      startDuration.record(seconds, { "sandbox.cause": cause });
    },
    stopped(reason) {
      stops.add(1, { "sandbox.stop_reason": reason });
    },
    viewClosed(seconds) {
      viewDuration.record(seconds);
    },
    backendCall(op, outcome, ms) {
      calls.add(1, { "opensandbox.op": op, outcome });
      callDuration.record(ms, { "opensandbox.op": op });
    },
    readGaugesWith(g) {
      gauges = g;
    },
  };
}

let current: SandboxInstruments | undefined;

/** Made on first use, after telemetry is set up; reset for tests that set it up anew. */
export function sandboxInstruments(): SandboxInstruments {
  current ??= createSandboxInstruments();
  return current;
}

export function resetSandboxInstruments(): void {
  current = undefined;
}
