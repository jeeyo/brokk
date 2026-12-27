// Phase 8's metrics (addendum, "The metrics catalogue"), from the same meter
// as instruments.ts:
//
//   brokk.retention.runs           counter, outcome (done, failed)
//   brokk.retention.rows           counter, retention.step
//   brokk.retention.last_success   gauge, unix seconds of the last finished
//                                  pass; absent until there is one

import { getMeter, startAtZero } from "@brokk/telemetry";

export interface RetentionInstruments {
  passed(outcome: "done" | "failed"): void;
  rows(step: string, count: number): void;
  /** Sets the time of the last finished pass. */
  succeededAt(at: Date): void;
}

export function createRetentionInstruments(): RetentionInstruments {
  const meter = getMeter("brokk-core");
  const runs = meter.createCounter("brokk.retention.runs", {
    description: "Retention passes, by outcome",
  });
  startAtZero(runs, [{ outcome: "done" }, { outcome: "failed" }]);
  const rows = meter.createCounter("brokk.retention.rows", {
    description: "Rows deleted or emptied by the retention job, by step",
  });
  const last = meter.createObservableGauge("brokk.retention.last_success", {
    description: "When the retention job last finished every step",
    unit: "s",
  });
  let lastSeconds: number | undefined;
  last.addCallback((result) => {
    if (lastSeconds !== undefined) result.observe(lastSeconds);
  });
  return {
    passed(outcome) {
      runs.add(1, { outcome });
    },
    rows(step, count) {
      if (count > 0) rows.add(count, { "retention.step": step });
    },
    succeededAt(at) {
      lastSeconds = Math.floor(at.getTime() / 1000);
    },
  };
}

let current: RetentionInstruments | undefined;

/** Made on first use, after telemetry is set up; reset for tests that set it up anew. */
export function retentionInstruments(): RetentionInstruments {
  current ??= createRetentionInstruments();
  return current;
}

export function resetRetentionInstruments(): void {
  current = undefined;
}
