// Phase 4's metrics (addendum, "Telemetry"), made from the same meter as
// instruments.ts:
//
//   brokk.memory.pages            gauge, by memory.scope (counted every 5 minutes)
//   brokk.memory.writes           counter, by memory.scope, run.origin, outcome (ok, refused)
//   brokk.memory.search.duration  histogram in ms
//   brokk.memory.search.results   histogram
//   brokk.memory.index.chars      histogram
//   brokk.memory.index.truncated  counter
//
// No title, body, query, snippet or link title is ever an attribute.

import { getMeter } from "@brokk/telemetry";

export const PAGE_COUNT_MS = 5 * 60_000;

export interface MemoryInstruments {
  write(
    scope: "private" | "shared",
    origin: string,
    outcome: "ok" | "refused",
  ): void;
  search(durationMs: number, results: number): void;
  index(chars: number, truncated: boolean): void;
  /** Where the pages gauge reads its counts from (the service sets it). */
  countPagesWith(read: () => Promise<{ scope: string; count: number }[]>): void;
}

export function createMemoryInstruments(): MemoryInstruments {
  const meter = getMeter("brokk-core");
  const writes = meter.createCounter("brokk.memory.writes", {
    description: "Memory page writes by runs, by scope, origin and outcome",
  });
  const searchDuration = meter.createHistogram("brokk.memory.search.duration", {
    description: "Memory search duration",
    unit: "ms",
  });
  const searchResults = meter.createHistogram("brokk.memory.search.results", {
    description: "Results per memory search",
  });
  const indexChars = meter.createHistogram("brokk.memory.index.chars", {
    description: "Characters of quoted lines in a run's memory index",
  });
  const indexTruncated = meter.createCounter("brokk.memory.index.truncated", {
    description: "Memory indexes that left pages out",
  });
  const pages = meter.createObservableGauge("brokk.memory.pages", {
    description: "Memory pages, by scope",
  });

  let reader: (() => Promise<{ scope: string; count: number }[]>) | undefined;
  let last:
    { at: number; counts: { scope: string; count: number }[] } | undefined;
  let reading: Promise<void> | undefined;
  pages.addCallback(async (result) => {
    if (!reader) return;
    if (!last || Date.now() - last.at >= PAGE_COUNT_MS) {
      reading ??= reader()
        .then((counts) => {
          last = { at: Date.now(), counts };
        })
        .catch(() => {
          // The database is not answering; keep the last counts.
        })
        .finally(() => {
          reading = undefined;
        });
      await reading;
    }
    for (const c of last?.counts ?? [])
      result.observe(c.count, { "memory.scope": c.scope });
  });

  return {
    write(scope, origin, outcome) {
      writes.add(1, { "memory.scope": scope, "run.origin": origin, outcome });
    },
    search(durationMs, results) {
      searchDuration.record(durationMs);
      searchResults.record(results);
    },
    index(chars, truncated) {
      indexChars.record(chars);
      if (truncated) indexTruncated.add(1);
    },
    countPagesWith(read) {
      reader = read;
      last = undefined;
    },
  };
}

let current: MemoryInstruments | undefined;

/**
 * The process's memory instruments, made on first use (after telemetry is
 * set up, so they use the real meter). `resetMemoryInstruments` makes the
 * next use build them again, for tests that set up telemetry anew.
 */
export function memoryInstruments(): MemoryInstruments {
  current ??= createMemoryInstruments();
  return current;
}

export function resetMemoryInstruments(): void {
  current = undefined;
}
