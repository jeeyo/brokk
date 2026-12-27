// brokk-caldav's metrics (addendum, "Telemetry"). Attributes are allowed
// field names only: the method and the status Radicale answered.

import { getMeter, type Counter, type Histogram } from "@brokk/telemetry";

export interface CaldavInstruments {
  requests: Counter;
  duration: Histogram;
}

export function createInstruments(radicaleUp: () => number): CaldavInstruments {
  const meter = getMeter("brokk-caldav");
  meter
    .createObservableGauge("brokk.caldav.radicale_up", {
      description: "1 when the last check of Radicale succeeded",
    })
    .addCallback((r) => r.observe(radicaleUp()));
  return {
    requests: meter.createCounter("brokk.caldav.requests", {
      description: "Requests to Radicale, by method and status",
    }),
    duration: meter.createHistogram("brokk.caldav.request.duration", {
      description: "Time for one request to Radicale",
      unit: "ms",
    }),
  };
}
