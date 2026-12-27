// brokk-decision's metrics (Phase 13):
//
//   brokk.decision.requests   counter, by outcome (answered, refused,
//                             unavailable)
//   brokk.decision.duration   histogram in ms, by outcome: one request to the
//                             provider, model loading included
//   brokk.decision.tokens     counter: the tokens read, where the provider
//                             says

import { getMeter, startAtZero } from "@brokk/telemetry";

export type Outcome = "answered" | "refused" | "unavailable";

export interface DecisionInstruments {
  asked(outcome: Outcome, ms: number): void;
  read(tokens: number): void;
}

export const noInstruments: DecisionInstruments = {
  asked() {},
  read() {},
};

export function createDecisionInstruments(): DecisionInstruments {
  const meter = getMeter("brokk-decision");
  const requests = meter.createCounter("brokk.decision.requests", {
    description: "Requests to the decision model's provider, by outcome",
  });
  const duration = meter.createHistogram("brokk.decision.duration", {
    description: "Time the provider took for one request",
    unit: "ms",
  });
  const tokens = meter.createCounter("brokk.decision.tokens", {
    description: "Tokens the decision model read",
  });
  startAtZero(
    requests,
    ["answered", "refused", "unavailable"].map((outcome) => ({ outcome })),
  );
  startAtZero(tokens);
  return {
    asked(outcome, ms) {
      requests.add(1, { outcome });
      duration.record(ms, { outcome });
    },
    read: (n) => tokens.add(n),
  };
}
