// brokk-sandbox-internal-proxy's metrics (Phase 7 addendum, "Telemetry"):
//
//   brokk.sandbox_internal_proxy.requests              counter, proxy.outcome
//   brokk.sandbox_internal_proxy.connections           gauge (open piped connections)
//   brokk.sandbox_internal_proxy.connection.duration   histogram in s
//
// Never a hostname or a token.

import { getMeter, startAtZero } from "@brokk/telemetry";
import type { Outcome } from "./access.js";

export interface ProxyInstruments {
  request(outcome: Outcome): void;
  connectionClosed(seconds: number): void;
  openWith(read: () => number): void;
}

export function createProxyInstruments(): ProxyInstruments {
  const meter = getMeter("brokk-sandbox-internal-proxy");
  const requests = meter.createCounter(
    "brokk.sandbox_internal_proxy.requests",
    {
      description: "CONNECT requests, by outcome",
    },
  );
  const outcomes: Outcome[] = [
    "allowed",
    "no_token",
    "unknown_token",
    "not_listed",
    "bad_port",
    "bad_request",
  ];
  startAtZero(
    requests,
    outcomes.map((o) => ({ "proxy.outcome": o })),
  );
  const duration = meter.createHistogram(
    "brokk.sandbox_internal_proxy.connection.duration",
    {
      description: "How long an allowed connection stayed open",
      unit: "s",
    },
  );
  const open = meter.createObservableGauge(
    "brokk.sandbox_internal_proxy.connections",
    {
      description: "Open piped connections",
    },
  );
  let read: (() => number) | undefined;
  open.addCallback((r) => {
    if (read) r.observe(read());
  });
  return {
    request: (outcome) => requests.add(1, { "proxy.outcome": outcome }),
    connectionClosed: (s) => duration.record(s),
    openWith: (f) => {
      read = f;
    },
  };
}
