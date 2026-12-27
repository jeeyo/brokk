// Every metric brokk-core defines is in the catalogue, dashboards/names.ts
// (Phase 8 addendum, "The metrics catalogue"): the names are read from the
// meter in use while each instrument factory runs, and, as a backstop for a
// factory this test does not call, from the sources.
import { fileURLToPath } from "node:url";
import {
  instrumentNamesInSources,
  recordInstrumentNames,
} from "@brokk/telemetry";
import { describe, expect, it } from "vitest";
import { createCalendarInstruments } from "./calendar-instruments.js";
import { createInstruments } from "./instruments.js";
import { createMemoryInstruments } from "./memory-instruments.js";
import { createOutputInstruments } from "./output-instruments.js";
import { createRetentionInstruments } from "./retention-instruments.js";
import { createWatchInstruments } from "./watch-instruments.js";
import { createSandboxInstruments } from "./sandbox-instruments.js";

// Lane B's catalogue, imported read-only (plain TypeScript, no imports).
const NAMES = new URL("../../../../dashboards/names.ts", import.meta.url).href;
interface Names {
  metricsOf(process: string): readonly { name: string }[];
}

describe("brokk-core's instruments", () => {
  it("are each in dashboards/names.ts", async () => {
    const names = (await import(NAMES)) as Names;
    const catalogue = new Set(names.metricsOf("core").map((m) => m.name));
    const used = recordInstrumentNames(() => {
      createInstruments({
        poolInUse: async () => 0,
        integrationConnections: async () => [],
        runGauges: async () => ({ queue: [], paused: [], requests: [] }),
      });
      createSandboxInstruments();
      createOutputInstruments();
      createMemoryInstruments();
      createCalendarInstruments(() => undefined);
      createRetentionInstruments();
      createWatchInstruments();
    });
    expect(used.length).toBeGreaterThan(40);
    expect(used.filter((n) => !catalogue.has(n))).toEqual([]);

    const written = instrumentNamesInSources(
      fileURLToPath(new URL("../", import.meta.url)),
    );
    expect(written.filter((n) => !used.includes(n))).toEqual([]);
  });
});
