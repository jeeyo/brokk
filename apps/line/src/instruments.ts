// brokk-line's metrics (addendum, "Telemetry"). Attributes are allowed field
// names only; values are kinds and outcomes, never ids or text.

import {
  BYTE_BUCKETS,
  LONG_MS_BUCKETS,
  getMeter,
  startAtZero,
  type Counter,
  type Histogram,
} from "@brokk/telemetry";

export interface LineInstruments {
  eventsReceived: Counter;
  storeDelay: Histogram;
  heartbeats: Counter;
  mediaDownloads: Counter;
  mediaBytes: Histogram;
  purgedFiles: Counter;
  logins: Counter;
  blockedWrites: Counter;
}

export interface GaugeSources {
  /** 1 when listening and LINE sent something in the last 60 seconds. */
  connected(): number;
  /** Seconds since the last ping or operation; omitted when none yet. */
  lastExchangeAgeSeconds(): number | undefined;
}

export function createInstruments(gauges: GaugeSources): LineInstruments {
  const meter = getMeter("brokk-line");
  meter
    .createObservableGauge("brokk.line.connected", {
      description:
        "1 while listening and LINE sent a ping or operation in the last 60 seconds",
    })
    .addCallback((r) => r.observe(gauges.connected()));
  meter
    .createObservableGauge("brokk.line.last_exchange_age", {
      description: "Seconds since the last ping or operation from LINE",
      unit: "s",
    })
    .addCallback((r) => {
      const age = gauges.lastExchangeAgeSeconds();
      if (age !== undefined) r.observe(age);
    });
  const instruments: LineInstruments = {
    eventsReceived: meter.createCounter("brokk.line.events_received", {
      description: "Events received from LINE, by kind",
    }),
    storeDelay: meter.createHistogram("brokk.line.store_delay", {
      description: "Time from a message's sent time to its insert",
      unit: "ms",
      advice: { explicitBucketBoundaries: LONG_MS_BUCKETS },
    }),
    heartbeats: meter.createCounter("brokk.line.heartbeats", {
      description: "Heartbeat timer ticks, by outcome",
    }),
    mediaDownloads: meter.createCounter("brokk.line.media_downloads", {
      description: "Image downloads, by outcome",
    }),
    mediaBytes: meter.createHistogram("brokk.line.media_bytes", {
      description: "Size of downloaded images",
      unit: "By",
      advice: { explicitBucketBoundaries: BYTE_BUCKETS },
    }),
    purgedFiles: meter.createCounter("brokk.line.purged_files", {
      description: "Media files deleted by purge",
    }),
    logins: meter.createCounter("brokk.line.logins", {
      description: "Login attempts, by outcome",
    }),
    blockedWrites: meter.createCounter("brokk.line.blocked_writes", {
      description: "LINEJS write calls refused by the guard. Expected 0.",
    }),
  };
  startAtZero(instruments.logins, [{ outcome: "ok" }]);
  startAtZero(instruments.blockedWrites);
  startAtZero(instruments.purgedFiles);
  return instruments;
}
