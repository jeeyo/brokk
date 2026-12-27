// Every metric brokk-sandbox-internal-proxy defines is in the catalogue, dashboards/names.ts
// (Phase 8 addendum, "The metrics catalogue"): the names are read from the
// meter in use while the instrument factory runs, and, as a backstop, from
// the sources.
import { fileURLToPath } from "node:url";
import {
  instrumentNamesInSources,
  recordInstrumentNames,
} from "@brokk/telemetry";
import { describe, expect, it } from "vitest";
import { createProxyInstruments } from "./instruments.js";

// Lane B's catalogue, imported read-only (plain TypeScript, no imports).
const NAMES = new URL("../../../dashboards/names.ts", import.meta.url).href;
interface Names {
  metricsOf(process: string): readonly { name: string }[];
}

describe("brokk-sandbox-internal-proxy's instruments", () => {
  it("are each in dashboards/names.ts", async () => {
    const names = (await import(NAMES)) as Names;
    const catalogue = new Set(
      names.metricsOf("sandbox-internal-proxy").map((m) => m.name),
    );
    const used = recordInstrumentNames(() => {
      createProxyInstruments();
    });
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((n) => !catalogue.has(n))).toEqual([]);

    const written = instrumentNamesInSources(
      fileURLToPath(new URL("./", import.meta.url)),
    );
    expect(written.filter((n) => !used.includes(n))).toEqual([]);
  });
});
