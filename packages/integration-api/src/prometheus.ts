// What brokk-prometheus and brokk-core share about Prometheus instances
// (Phase 12 addendum): the instance file, its checks, and the declaration
// each instance serves. Both processes build an instance's declaration from
// the same file with prometheusDeclaration, so brokk-core's declaration check
// still compares like with like.
//
// An instance is one integration with a fixed set of signals: each signal is
// one metric pinned to one series per location by fixed label matchers. A
// bot picks a signal and a location from enums and never writes PromQL, so a
// bot holding an instance can reach only that instance's metrics.
import { readFileSync } from "node:fs";
import { CALDAV_INTEGRATION } from "./caldav.js";
import { FRESHRSS_INTEGRATION } from "./freshrss.js";
import { LINE_INTEGRATION } from "./line.js";
import {
  INTERFACE_VERSION,
  type CapabilityDeclaration,
  type ReadDescription,
} from "./types.js";

export const PROMETHEUS_NOW = "now";
export const PROMETHEUS_HISTORY = "history";
export const PROMETHEUS_FORECAST = "forecast";

export const HISTORY_SUMMARIES = ["points", "avg", "min", "max"] as const;
export type HistorySummary = (typeof HISTORY_SUMMARIES)[number];

/** How far back `history` may look: Prometheus keeps 15 days. */
export const HISTORY_MAX_DAYS = 15;
/** The most points `history` returns with `summary: "points"`. */
export const HISTORY_MAX_POINTS = 96;
/** The smallest step of `history` points (the exporter's fastest poll). */
export const HISTORY_MIN_STEP_SECONDS = 900;
/** The forecast window when none is given, and the longest the exporter holds. */
export const FORECAST_DEFAULT_HOURS = 24;
export const FORECAST_MAX_HOURS = 48;

/** One metric, pinned to one series per location. */
export interface PrometheusSignal {
  metric: string;
  /** Fixed label matchers (exact equality) added to every query. */
  match: Readonly<Record<string, string>>;
  unit: string;
  help: string;
  /** `wmo_code`: results also give the weather condition in words. */
  kind: "number" | "wmo_code";
  /** The freshness group that dates this signal's readings. */
  freshnessGroup?: string;
}

export interface FreshnessGroup {
  /** Matchers that pick this group's reading-time series. */
  match: Readonly<Record<string, string>>;
  /** Matchers that pick this group's poll-status series (`upMetric`). */
  up?: Readonly<Record<string, string>>;
  staleAfterSeconds: number;
}

export interface PrometheusFreshness {
  /** A gauge of Unix seconds: when the source took the reading. */
  metric: string;
  /** A gauge, 1 when the source's last poll worked. */
  upMetric?: string;
  groups: Readonly<Record<string, FreshnessGroup>>;
}

export interface PrometheusForecast {
  /** An HTTP JSON source of hourly future values (an array of rows with `time`). */
  url: string;
  locationParam: string;
  /** The source's field name -> a signal name. Fields not listed are dropped. */
  fields: Readonly<Record<string, string>>;
}

export interface PrometheusInstance {
  name: string;
  title: string;
  description: string;
  metricPrefixes: readonly string[];
  locationLabel: string;
  /** Label value -> words for the owner and the model. */
  locations: Readonly<Record<string, string>>;
  signals: Readonly<Record<string, PrometheusSignal>>;
  freshness?: PrometheusFreshness;
  forecast?: PrometheusForecast;
}

/** The instance file is wrong. The message names the place, never a value. */
export class InstanceFileError extends Error {
  override readonly name = "InstanceFileError";
}

const INSTANCE_NAME = /^[a-z][a-z_]{1,30}$/;
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SHORT_NAME = /^[a-z][a-z0-9_]{0,30}$/;
const LOCATION = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const LABEL_VALUE_MAX = 100;
const RESERVED = new Set([
  LINE_INTEGRATION,
  CALDAV_INTEGRATION,
  FRESHRSS_INTEGRATION,
]);

type Obj = Record<string, unknown>;

function fail(at: string, problem: string): never {
  throw new InstanceFileError(`${at}: ${problem}`);
}

function obj(v: unknown, at: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    fail(at, "must be an object");
  return v as Obj;
}

function only(o: Obj, at: string, allowed: readonly string[]): void {
  for (const k of Object.keys(o))
    if (!allowed.includes(k)) fail(`${at}.${k}`, "is not a known field");
}

function str(v: unknown, at: string, max: number, empty = false): string {
  if (typeof v !== "string" || v.length > max || (!empty && !v.trim()))
    fail(at, `must be a ${empty ? "" : "non-empty "}string of at most ${max}`);
  return v;
}

function count(o: Obj, at: string, min: number, max: number): void {
  const n = Object.keys(o).length;
  if (n < min || n > max) fail(at, `must have ${min} to ${max} entries`);
}

function matchers(v: unknown, at: string, banned: string): Obj {
  if (v === undefined) return {};
  const o = obj(v, at);
  count(o, at, 0, 10);
  for (const [k, x] of Object.entries(o)) {
    if (!LABEL_NAME.test(k) || k.startsWith("__"))
      fail(`${at}.${k}`, "is not a label name");
    if (k === banned) fail(`${at}.${k}`, "is the location label");
    str(x, `${at}.${k}`, LABEL_VALUE_MAX);
  }
  return o;
}

function metric(v: unknown, at: string, prefixes: readonly string[]): string {
  const m = str(v, at, 200);
  if (!METRIC_NAME.test(m)) fail(at, "is not a metric name");
  if (!prefixes.some((p) => m.startsWith(p)))
    fail(at, "does not start with one of metricPrefixes");
  return m;
}

function parseInstance(v: unknown, at: string): PrometheusInstance {
  const o = obj(v, at);
  if ("adminOnly" in o)
    fail(
      `${at}.adminOnly`,
      "is reserved for a later phase; an instance only the admin may hold is not built yet",
    );
  only(o, at, [
    "name",
    "title",
    "description",
    "metricPrefixes",
    "locationLabel",
    "locations",
    "signals",
    "freshness",
    "forecast",
  ]);
  const name = str(o["name"], `${at}.name`, 31);
  if (!INSTANCE_NAME.test(name))
    fail(`${at}.name`, "must match ^[a-z][a-z_]{1,30}$");
  if (RESERVED.has(name)) fail(`${at}.name`, "is a built-in integration");

  const prefixesRaw = o["metricPrefixes"];
  if (
    !Array.isArray(prefixesRaw) ||
    prefixesRaw.length === 0 ||
    prefixesRaw.length > 10
  )
    fail(`${at}.metricPrefixes`, "must be a list of 1 to 10 prefixes");
  const metricPrefixes = prefixesRaw.map((p, i) => {
    const s = str(p, `${at}.metricPrefixes[${i}]`, 100);
    if (!/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(s))
      fail(`${at}.metricPrefixes[${i}]`, "is not a metric name prefix");
    return s;
  });

  const locationLabel = str(o["locationLabel"], `${at}.locationLabel`, 100);
  if (!LABEL_NAME.test(locationLabel) || locationLabel.startsWith("__"))
    fail(`${at}.locationLabel`, "is not a label name");

  const locs = obj(o["locations"], `${at}.locations`);
  count(locs, `${at}.locations`, 1, 50);
  const locations: Record<string, string> = {};
  for (const [k, x] of Object.entries(locs)) {
    if (!LOCATION.test(k))
      fail(`${at}.locations.${k}`, "must match ^[a-z0-9][a-z0-9_-]{0,39}$");
    locations[k] = str(x, `${at}.locations.${k}`, 100);
  }

  let freshness: PrometheusFreshness | undefined;
  if (o["freshness"] !== undefined) {
    const fa = `${at}.freshness`;
    const f = obj(o["freshness"], fa);
    only(f, fa, ["metric", "upMetric", "groups"]);
    const upMetric =
      f["upMetric"] === undefined
        ? undefined
        : metric(f["upMetric"], `${fa}.upMetric`, metricPrefixes);
    const g = obj(f["groups"], `${fa}.groups`);
    count(g, `${fa}.groups`, 1, 10);
    const groups: Record<string, FreshnessGroup> = {};
    for (const [k, x] of Object.entries(g)) {
      const ga = `${fa}.groups.${k}`;
      if (!SHORT_NAME.test(k)) fail(ga, "is not a group name");
      const go = obj(x, ga);
      only(go, ga, ["match", "up", "staleAfterSeconds"]);
      const stale = go["staleAfterSeconds"];
      if (
        typeof stale !== "number" ||
        !Number.isInteger(stale) ||
        stale < 60 ||
        stale > 7 * 86_400
      )
        fail(`${ga}.staleAfterSeconds`, "must be whole seconds, 60 to 604800");
      if (go["up"] !== undefined && upMetric === undefined)
        fail(`${ga}.up`, "needs freshness.upMetric");
      groups[k] = {
        match: matchers(go["match"], `${ga}.match`, locationLabel) as Record<
          string,
          string
        >,
        ...(go["up"] !== undefined
          ? {
              up: matchers(go["up"], `${ga}.up`, locationLabel) as Record<
                string,
                string
              >,
            }
          : {}),
        staleAfterSeconds: stale,
      };
    }
    freshness = {
      metric: metric(f["metric"], `${fa}.metric`, metricPrefixes),
      ...(upMetric ? { upMetric } : {}),
      groups,
    };
  }

  const sigs = obj(o["signals"], `${at}.signals`);
  count(sigs, `${at}.signals`, 1, 50);
  const signals: Record<string, PrometheusSignal> = {};
  for (const [k, x] of Object.entries(sigs)) {
    const sa = `${at}.signals.${k}`;
    if (!SHORT_NAME.test(k)) fail(sa, "must match ^[a-z][a-z0-9_]{0,30}$");
    const so = obj(x, sa);
    only(so, sa, ["metric", "match", "unit", "help", "kind", "freshnessGroup"]);
    const kind = so["kind"] ?? "number";
    if (kind !== "number" && kind !== "wmo_code")
      fail(`${sa}.kind`, "must be number or wmo_code");
    const group = so["freshnessGroup"];
    if (group !== undefined) {
      str(group, `${sa}.freshnessGroup`, 31);
      if (!freshness?.groups[group as string])
        fail(`${sa}.freshnessGroup`, "names no freshness group");
    }
    signals[k] = {
      metric: metric(so["metric"], `${sa}.metric`, metricPrefixes),
      match: matchers(so["match"], `${sa}.match`, locationLabel) as Record<
        string,
        string
      >,
      unit: str(so["unit"] ?? "", `${sa}.unit`, 20, true),
      help: str(so["help"], `${sa}.help`, 200),
      kind,
      ...(group !== undefined ? { freshnessGroup: group as string } : {}),
    };
  }

  let forecast: PrometheusForecast | undefined;
  if (o["forecast"] !== undefined) {
    const fa = `${at}.forecast`;
    const f = obj(o["forecast"], fa);
    only(f, fa, ["url", "locationParam", "fields"]);
    const url = str(f["url"], `${fa}.url`, 500);
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
    } catch {
      fail(`${fa}.url`, "must be an http(s) address");
    }
    const locationParam = str(f["locationParam"], `${fa}.locationParam`, 40);
    if (!/^[a-z_]+$/.test(locationParam))
      fail(`${fa}.locationParam`, "must match ^[a-z_]+$");
    const fields = obj(f["fields"], `${fa}.fields`);
    count(fields, `${fa}.fields`, 1, 50);
    const seen = new Set<string>();
    for (const [k, x] of Object.entries(fields)) {
      if (!/^[a-zA-Z0-9_]{1,40}$/.test(k))
        fail(`${fa}.fields.${k}`, "is not a field name");
      const s = str(x, `${fa}.fields.${k}`, 31);
      if (!signals[s]) fail(`${fa}.fields.${k}`, "names no signal");
      if (seen.has(s)) fail(`${fa}.fields.${k}`, "repeats a signal");
      seen.add(s);
    }
    forecast = {
      url,
      locationParam,
      fields: fields as Record<string, string>,
    };
  }

  return {
    name,
    title: str(o["title"], `${at}.title`, 60),
    description: str(o["description"], `${at}.description`, 500),
    metricPrefixes,
    locationLabel,
    locations,
    signals,
    ...(freshness ? { freshness } : {}),
    ...(forecast ? { forecast } : {}),
  };
}

/** Checks the parsed instance file. Throws InstanceFileError naming the first problem. */
export function parseInstances(value: unknown): PrometheusInstance[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20)
    fail("instances", "must be a list of 1 to 20 instances");
  const out = value.map((v, i) => parseInstance(v, `instances[${i}]`));
  const names = new Set<string>();
  for (const i of out) {
    if (names.has(i.name)) fail(`instance ${i.name}`, "is named twice");
    names.add(i.name);
  }
  return out;
}

/** Reads and checks an instance file. Throws InstanceFileError. */
export function readInstancesFile(path: string): PrometheusInstance[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new InstanceFileError("the file cannot be read");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InstanceFileError("the file is not JSON");
  }
  return parseInstances(parsed);
}

/** The reads an instance serves: `now`, `history`, and `forecast` when it has one. */
export function prometheusReads(i: PrometheusInstance): ReadDescription[] {
  const location = {
    type: "enum",
    required: true,
    values: Object.keys(i.locations),
  } as const;
  const reads: ReadDescription[] = [
    { name: PROMETHEUS_NOW, input: { location }, output: "json" },
    {
      name: PROMETHEUS_HISTORY,
      input: {
        signal: {
          type: "enum",
          required: true,
          values: Object.keys(i.signals),
        },
        location,
        from: { type: "timestamp", required: true },
        to: { type: "timestamp", required: true },
        summary: {
          type: "enum",
          required: false,
          values: HISTORY_SUMMARIES,
        },
      },
      output: "json",
    },
  ];
  if (i.forecast)
    reads.push({
      name: PROMETHEUS_FORECAST,
      input: {
        location,
        from: { type: "timestamp", required: false },
        to: { type: "timestamp", required: false },
      },
      output: "json",
    });
  return reads;
}

/** What brokk-prometheus serves on GET /i/<name>/v1/capabilities, and brokk-core expects. */
export function prometheusDeclaration(
  i: PrometheusInstance,
): CapabilityDeclaration {
  return {
    integration: i.name,
    title: i.title,
    description: i.description,
    interfaceVersion: INTERFACE_VERSION,
    capabilities: ["read"],
    reads: prometheusReads(i),
    actions: [],
    purge: false,
    login: "none",
  };
}

/** The path prefix one instance is served under by brokk-prometheus. */
export function instancePath(name: string): string {
  return `/i/${name}`;
}

/** WMO weather interpretation codes in words, as the Weather dashboard shows them. */
export const WMO_WORDS: Readonly<Record<number, string>> = {
  0: "Clear",
  1: "Mostly clear",
  2: "Partly cloudy",
  3: "Overcast",
  45: "Fog",
  48: "Freezing fog",
  51: "Light drizzle",
  53: "Drizzle",
  55: "Heavy drizzle",
  56: "Freezing drizzle",
  57: "Freezing drizzle",
  61: "Light rain",
  63: "Rain",
  65: "Heavy rain",
  66: "Freezing rain",
  67: "Freezing rain",
  71: "Light snow",
  73: "Snow",
  75: "Heavy snow",
  77: "Snow grains",
  80: "Light showers",
  81: "Showers",
  82: "Violent showers",
  85: "Snow showers",
  86: "Snow showers",
  95: "Thunderstorm",
  96: "Thunderstorm, hail",
  99: "Thunderstorm, hail",
};

/** The condition in words, or undefined for a code the dashboard does not map. */
export function wmoText(code: number): string | undefined {
  return WMO_WORDS[code];
}
