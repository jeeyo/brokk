// For the instrument-name tests (Phase 8 addendum, "The metrics catalogue"):
// every app's test reads the names of the instruments it creates from the
// meter in use and checks each is in dashboards/names.ts.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { metrics, type Meter, type MeterProvider } from "@opentelemetry/api";
import { MeterProvider as SdkMeterProvider } from "@opentelemetry/sdk-metrics";

/**
 * Runs `fn` with a global meter provider that records the name of every
 * instrument created, and answers the names. The global meter provider is
 * removed afterwards (call setupTelemetry again if a test needs one).
 */
export function recordInstrumentNames(fn: () => void): string[] {
  const names = new Set<string>();
  const inner = new SdkMeterProvider();
  const wrap = (meter: Meter): Meter =>
    new Proxy(meter, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (
          typeof key === "string" &&
          key.startsWith("create") &&
          typeof value === "function"
        ) {
          return (name: string, ...rest: unknown[]) => {
            names.add(name);
            return (value as (...a: unknown[]) => unknown).call(
              target,
              name,
              ...rest,
            );
          };
        }
        return value;
      },
    });
  const provider: MeterProvider = {
    getMeter: (name, version, options) =>
      wrap(inner.getMeter(name, version, options)),
  };
  metrics.disable();
  metrics.setGlobalMeterProvider(provider);
  try {
    fn();
  } finally {
    metrics.disable();
  }
  return [...names].sort();
}

const CREATE =
  /\.create(?:Counter|UpDownCounter|Histogram|Gauge|ObservableGauge|ObservableCounter|ObservableUpDownCounter)\(\s*["'`]([^"'`]+)["'`]/g;

/** Instrument names written in the sources under `dir` (tests left out): the backstop for a factory a test forgot to call. */
export function instrumentNamesInSources(dir: string): string[] {
  const names = new Set<string>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const path = join(d, name);
      if (statSync(path).isDirectory()) {
        if (name !== "node_modules" && name !== "dist") walk(path);
      } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        for (const m of readFileSync(path, "utf8").matchAll(CREATE))
          if (m[1]) names.add(m[1]);
      }
    }
  };
  walk(dir);
  return [...names].sort();
}
