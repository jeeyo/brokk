// The three reads of an instance (Phase 12 addendum, "Reads"): `now`,
// `history` and, for an instance with a forecast source, `forecast`. Inputs
// arrive already checked against the declaration (enums and timestamps);
// the window rules are checked here.
import {
  FORECAST_DEFAULT_HOURS,
  FORECAST_MAX_HOURS,
  HISTORY_MAX_DAYS,
  HISTORY_MAX_POINTS,
  HISTORY_MIN_STEP_SECONDS,
  IntegrationError,
  PROMETHEUS_FORECAST,
  PROMETHEUS_HISTORY,
  PROMETHEUS_NOW,
  wmoText,
  type FetchLike,
  type HistorySummary,
  type Input,
  type PrometheusInstance,
  type PrometheusSignal,
  type ReadHandler,
} from "@brokk/integration-api";
import { pinned, type PrometheusClient, type Sample } from "./promql.js";

/** At most this many queries of one read are in flight at once. */
export const READ_CONCURRENCY = 8;
/** The finest step a summary is computed from (the scrape interval). */
export const SUMMARY_MIN_STEP_SECONDS = 60;
/** Prometheus refuses a range query of more than 11,000 points. */
const RANGE_MAX_POINTS = 10_000;

export interface ReadDeps {
  prometheus: PrometheusClient;
  /** For the forecast source. */
  fetch: FetchLike;
  timeoutMs: number;
  now: () => Date;
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

/** Runs `tasks` with at most `limit` in flight. */
async function pooled<T>(
  tasks: readonly (() => Promise<T>)[],
  limit: number,
): Promise<T[]> {
  const out = new Array<T>(tasks.length);
  let next = 0;
  async function worker() {
    while (next < tasks.length) {
      const i = next++;
      out[i] = await (tasks[i] as () => Promise<T>)();
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, tasks.length) }, worker),
  );
  return out;
}

function withText(signal: PrometheusSignal, value: number): { text?: string } {
  if (signal.kind !== "wmo_code") return {};
  const text = wmoText(Math.round(value));
  return text === undefined ? {} : { text };
}

export function createReads(
  instance: PrometheusInstance,
  deps: ReadDeps,
): Record<string, ReadHandler> {
  const { prometheus } = deps;
  const where = (
    location: string,
    match: Readonly<Record<string, string>>,
  ) => ({
    ...match,
    [instance.locationLabel]: location,
  });
  const signalQuery = (s: PrometheusSignal, location: string) =>
    pinned(s.metric, where(location, s.match));

  async function now(_account: string, input: Input) {
    const location = input["location"] as string;
    const at = deps.now();
    const names = Object.keys(instance.signals);
    const f = instance.freshness;
    const groups = f ? Object.entries(f.groups) : [];
    const none = (): Promise<Sample[]> => Promise.resolve([]);
    const tasks: (() => Promise<Sample[]>)[] = [
      ...names.map(
        (n) => () =>
          prometheus.query(
            signalQuery(instance.signals[n] as PrometheusSignal, location),
            at,
          ),
      ),
      ...groups.map(([, g]) =>
        f
          ? () =>
              prometheus.query(pinned(f.metric, where(location, g.match)), at)
          : none,
      ),
      ...groups.map(([, g]) =>
        f?.upMetric && g.up
          ? () =>
              prometheus.query(
                pinned(f.upMetric as string, where(location, g.up ?? {})),
                at,
              )
          : none,
      ),
    ];
    const results = await pooled(tasks, READ_CONCURRENCY);
    const dated = new Map<
      string,
      { observedAt: string | null; stale: boolean }
    >();
    groups.forEach(([name, group], i) => {
      const time = results[names.length + i]?.[0]?.v;
      const up = results[names.length + groups.length + i]?.[0]?.v;
      const old =
        time === undefined ||
        at.getTime() / 1000 - time > group.staleAfterSeconds;
      dated.set(name, {
        observedAt: time === undefined ? null : iso(time),
        stale: old || up === 0,
      });
    });
    const values: Record<string, unknown> = {};
    names.forEach((n, i) => {
      const s = instance.signals[n] as PrometheusSignal;
      const sample = results[i]?.[0];
      if (!sample) {
        values[n] = { value: null, unit: s.unit, reason: "no_reading" };
        return;
      }
      values[n] = {
        value: sample.v,
        ...withText(s, sample.v),
        unit: s.unit,
        ...(s.freshnessGroup ? dated.get(s.freshnessGroup) : {}),
      };
    });
    return {
      location,
      locationName: instance.locations[location],
      values,
    };
  }

  async function history(_account: string, input: Input) {
    const name = input["signal"] as string;
    const s = instance.signals[name] as PrometheusSignal;
    const location = input["location"] as string;
    const summary = (input["summary"] ?? "points") as HistorySummary;
    if (s.kind === "wmo_code" && summary !== "points")
      throw new IntegrationError("bad_input", "summary");
    const at = deps.now();
    const from = new Date(input["from"] as string);
    let to = new Date(input["to"] as string);
    if (to.getTime() > at.getTime()) to = at;
    const earliest = at.getTime() - HISTORY_MAX_DAYS * 86_400_000;
    if (from.getTime() < earliest)
      throw new IntegrationError("bad_input", "from");
    if (from.getTime() >= to.getTime())
      throw new IntegrationError("bad_input", "to");
    const window = (to.getTime() - from.getTime()) / 1000;
    const head = {
      signal: name,
      help: s.help,
      unit: s.unit,
      location,
      locationName: instance.locations[location],
      from: from.toISOString(),
      to: to.toISOString(),
      summary,
    };
    const expr = signalQuery(s, location);

    if (summary === "points") {
      const step = Math.max(
        HISTORY_MIN_STEP_SECONDS,
        Math.ceil(window / HISTORY_MAX_POINTS / 60) * 60,
      );
      const samples = await prometheus.queryRange(expr, from, to, step);
      return {
        ...head,
        stepMinutes: step / 60,
        points: samples.slice(0, HISTORY_MAX_POINTS + 1).map((p) => ({
          time: iso(p.t),
          value: p.v,
          ...withText(s, p.v),
        })),
      };
    }

    const step = Math.max(
      SUMMARY_MIN_STEP_SECONDS,
      Math.ceil(window / RANGE_MAX_POINTS),
    );
    const samples = await prometheus.queryRange(expr, from, to, step);
    if (samples.length === 0)
      return { ...head, value: null, reason: "no_reading" };
    if (summary === "avg") {
      const sum = samples.reduce((a, p) => a + p.v, 0);
      return {
        ...head,
        value: Math.round((sum / samples.length) * 100) / 100,
        samples: samples.length,
      };
    }
    const pick = samples.reduce((best, p) =>
      summary === "min" ? (p.v < best.v ? p : best) : p.v > best.v ? p : best,
    );
    return {
      ...head,
      value: pick.v,
      at: iso(pick.t),
      samples: samples.length,
    };
  }

  async function forecast(_account: string, input: Input) {
    const source = instance.forecast;
    if (!source) throw new IntegrationError("unknown_read");
    const location = input["location"] as string;
    const at = deps.now();
    const latest = at.getTime() + FORECAST_MAX_HOURS * 3_600_000;
    let from =
      input["from"] === undefined ? at : new Date(input["from"] as string);
    if (from.getTime() < at.getTime()) from = at;
    let to =
      input["to"] === undefined
        ? new Date(from.getTime() + FORECAST_DEFAULT_HOURS * 3_600_000)
        : new Date(input["to"] as string);
    if (to.getTime() > latest) to = new Date(latest);
    if (to.getTime() <= from.getTime())
      throw new IntegrationError("bad_input", "to");

    const url = new URL(source.url);
    url.searchParams.set(source.locationParam, location);
    let rows: unknown;
    try {
      const response = await deps.fetch(url.toString(), {
        signal: AbortSignal.timeout(deps.timeoutMs),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      rows = await response.json();
    } catch {
      throw new IntegrationError("upstream_unavailable");
    }
    if (!Array.isArray(rows) || rows.length === 0)
      throw new IntegrationError("upstream_unavailable");

    // An hour row covers [time, time + 1 h): keep the hour `from` falls in.
    const startMs = from.getTime() - 3_600_000;
    const hours: Record<string, unknown>[] = [];
    for (const r of rows) {
      if (typeof r !== "object" || r === null) continue;
      const row = r as Record<string, unknown>;
      const t = typeof row["time"] === "string" ? Date.parse(row["time"]) : NaN;
      if (Number.isNaN(t) || t <= startMs || t >= to.getTime()) continue;
      const out: Record<string, unknown> = { time: new Date(t).toISOString() };
      for (const [field, signal] of Object.entries(source.fields)) {
        const v = row[field];
        if (typeof v !== "number" || !Number.isFinite(v)) continue;
        out[signal] = v;
        const s = instance.signals[signal] as PrometheusSignal;
        const text = withText(s, v).text;
        if (text !== undefined) out[`${signal}Text`] = text;
      }
      hours.push(out);
      if (hours.length >= FORECAST_MAX_HOURS) break;
    }
    if (hours.length === 0) throw new IntegrationError("upstream_unavailable");
    hours.sort((a, b) => String(a["time"]).localeCompare(String(b["time"])));
    const units: Record<string, string> = {};
    for (const signal of Object.values(source.fields)) {
      const unit = (instance.signals[signal] as PrometheusSignal).unit;
      if (unit) units[signal] = unit;
    }
    return {
      location,
      locationName: instance.locations[location],
      from: from.toISOString(),
      to: to.toISOString(),
      units,
      hours,
    };
  }

  return {
    [PROMETHEUS_NOW]: now,
    [PROMETHEUS_HISTORY]: history,
    ...(instance.forecast ? { [PROMETHEUS_FORECAST]: forecast } : {}),
  };
}
