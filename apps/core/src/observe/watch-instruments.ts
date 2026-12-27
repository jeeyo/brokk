// Phase 13's metrics (watches), from the same meter as instruments.ts:
//
//   brokk.watch.checks          counter, by outcome (nothing_new, judged, held,
//                               failed, no_access)
//   brokk.watch.items           counter, by outcome (yes, unsure, no)
//   brokk.watch.decision_time   histogram in ms: one question set to the
//                               decision model, model loading included

import { getMeter, startAtZero } from "@brokk/telemetry";

export interface WatchInstruments {
  checked(outcome: string): void;
  judged(outcome: string): void;
  asked(ms: number): void;
}

export const noWatchInstruments: WatchInstruments = {
  checked() {},
  judged() {},
  asked() {},
};

export function createWatchInstruments(): WatchInstruments {
  const meter = getMeter("brokk-core");
  const checks = meter.createCounter("brokk.watch.checks", {
    description: "Watch checks, by outcome",
  });
  const items = meter.createCounter("brokk.watch.items", {
    description: "Items judged by the decision model, by outcome",
  });
  const time = meter.createHistogram("brokk.watch.decision_time", {
    description: "Time the decision model took for one item",
    unit: "ms",
  });
  startAtZero(
    checks,
    ["nothing_new", "judged", "failed", "no_access"].map((outcome) => ({
      outcome,
    })),
  );
  startAtZero(
    items,
    ["yes", "unsure", "no"].map((outcome) => ({ outcome })),
  );
  return {
    checked: (outcome) => checks.add(1, { outcome }),
    judged: (outcome) => items.add(1, { outcome }),
    asked: (ms) => time.record(ms),
  };
}
