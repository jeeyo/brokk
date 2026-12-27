// Phase 6's metrics (addendum, "Telemetry"), made from the same meter as
// instruments.ts:
//
//   brokk.views                counter, by outcome (ok, refused) and view.reason
//   brokk.view_images          counter, by outcome
//   brokk.view_images.bytes    histogram
//   brokk.pushes               counter, by push.kind and outcome (sent, gone, failed)
//   brokk.push.duration        histogram in ms, by push.kind
//   brokk.push.subscriptions   gauge
//
// No view title or text, Express source, alert title, endpoint, key or push
// payload is ever an attribute.

import { BYTE_BUCKETS, getMeter } from "@brokk/telemetry";
import type { ViewReason } from "@brokk/views";

export const SUBSCRIPTION_COUNT_MS = 60_000;

export interface OutputInstruments {
  view(outcome: "ok" | "refused", reason?: ViewReason): void;
  viewImage(outcome: "ok" | "refused" | "error", bytes?: number): void;
  push(
    kind: string,
    outcome: "sent" | "gone" | "failed",
    durationMs: number,
  ): void;
  /** Where the subscriptions gauge reads its count from. */
  countSubscriptionsWith(read: () => Promise<number>): void;
}

export function createOutputInstruments(): OutputInstruments {
  const meter = getMeter("brokk-core");
  const views = meter.createCounter("brokk.views", {
    description: "view_render calls, by outcome and refusal reason",
  });
  const images = meter.createCounter("brokk.view_images", {
    description: "view_image calls, by outcome",
  });
  const imageBytes = meter.createHistogram("brokk.view_images.bytes", {
    description: "Bytes of each image given to the model",
    unit: "By",
    advice: { explicitBucketBoundaries: BYTE_BUCKETS },
  });
  const pushes = meter.createCounter("brokk.pushes", {
    description: "Push notifications, by kind and outcome",
  });
  const pushDuration = meter.createHistogram("brokk.push.duration", {
    description: "Time of one push request",
    unit: "ms",
  });
  const subscriptions = meter.createObservableGauge(
    "brokk.push.subscriptions",
    { description: "Browser push subscriptions" },
  );

  let reader: (() => Promise<number>) | undefined;
  let last: { at: number; count: number } | undefined;
  subscriptions.addCallback(async (result) => {
    if (!reader) return;
    if (!last || Date.now() - last.at >= SUBSCRIPTION_COUNT_MS) {
      try {
        last = { at: Date.now(), count: await reader() };
      } catch {
        // The database is not answering; keep the last count.
      }
    }
    if (last) result.observe(last.count);
  });

  return {
    view(outcome, reason) {
      views.add(1, reason ? { outcome, "view.reason": reason } : { outcome });
    },
    viewImage(outcome, bytes) {
      images.add(1, { outcome });
      if (bytes !== undefined) imageBytes.record(bytes);
    },
    push(kind, outcome, durationMs) {
      pushes.add(1, { "push.kind": kind, outcome });
      pushDuration.record(durationMs, { "push.kind": kind });
    },
    countSubscriptionsWith(read) {
      reader = read;
      last = undefined;
    },
  };
}

let current: OutputInstruments | undefined;

/**
 * The process's Phase 6 instruments, made on first use (after telemetry is
 * set up). `resetOutputInstruments` makes the next use build them again.
 */
export function outputInstruments(): OutputInstruments {
  current ??= createOutputInstruments();
  return current;
}

export function resetOutputInstruments(): void {
  current = undefined;
}
