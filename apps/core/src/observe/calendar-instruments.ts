// brokk-core's calendar proposal metrics (Phase 5 addendum, "Telemetry"):
//
//   brokk.proposals.executions        counter, by proposal.action, action.outcome
//   brokk.proposals.execute.duration  histogram in ms, by proposal.action
//   brokk.proposals.attempts          histogram per finished proposal, by proposal.action
//   brokk.caldav.reachable            gauge 0 or 1 (from the registry's health reads)
//
// Proposals by state and time to answer come from Phase 3's brokk.requests
// and brokk.requests.answer_time with request.kind = proposal.

import { getMeter } from "@brokk/telemetry";

export interface CalendarInstruments {
  /** One attempt; `outcome` is done, already_applied, changed_since, not_found or upstream_unavailable. */
  execution(action: string, outcome: string, durationMs: number): void;
  /** A proposal reached done or failed after this many attempts. */
  finished(action: string, attempts: number): void;
}

let created: CalendarInstruments | undefined;

export function createCalendarInstruments(
  reachable: () => boolean | undefined,
): CalendarInstruments {
  if (created) return created;
  const meter = getMeter("brokk-core.calendar");
  const executions = meter.createCounter("brokk.proposals.executions");
  const duration = meter.createHistogram("brokk.proposals.execute.duration", {
    unit: "ms",
  });
  const attempts = meter.createHistogram("brokk.proposals.attempts");
  meter
    .createObservableGauge("brokk.caldav.reachable")
    .addCallback((result) => {
      const r = reachable();
      if (r !== undefined) result.observe(r ? 1 : 0);
    });
  created = {
    execution(action, outcome, durationMs) {
      executions.add(1, {
        "proposal.action": action,
        "action.outcome": outcome,
      });
      duration.record(durationMs, { "proposal.action": action });
    },
    finished(action, n) {
      attempts.record(n, { "proposal.action": action });
    },
  };
  return created;
}
