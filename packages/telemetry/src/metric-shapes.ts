// Bucket limits for histograms, and first values for counters.
//
// OpenTelemetry's own limits end at 10 000 whatever the unit: 10 seconds for
// a metric in ms. A percentile of anything slower reads 10 seconds. A metric
// that can go past it names one of these.
import type { Attributes, Counter } from "@opentelemetry/api";

/** For `ms`, up to 30 minutes. */
export const LONG_MS_BUCKETS: number[] = [
  10, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 15_000, 20_000, 30_000,
  45_000, 60_000, 90_000, 120_000, 180_000, 300_000, 600_000, 1_800_000,
];

/** For tokens per run. */
export const TOKEN_BUCKETS: number[] = [
  100, 250, 500, 1000, 2500, 5000, 10_000, 15_000, 20_000, 30_000, 50_000,
  75_000, 100_000, 150_000, 250_000, 500_000, 1_000_000,
];

/** For `By`, up to 50 MB. */
export const BYTE_BUCKETS: number[] = [
  1000, 10_000, 50_000, 100_000, 250_000, 500_000, 1_000_000, 2_500_000,
  5_000_000, 10_000_000, 25_000_000, 50_000_000,
];

/**
 * Starts a counter at 0 for each set of attributes. Prometheus measures the
 * rise between two values, so a series whose first value is 1 loses that
 * event; after a restart it did so for every rare outcome.
 */
export function startAtZero(
  counter: Counter,
  series: readonly Attributes[] = [{}],
): void {
  for (const attributes of series) counter.add(0, attributes);
}
