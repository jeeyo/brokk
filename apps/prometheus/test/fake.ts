// A Prometheus and a weather exporter in memory, as a FetchLike. It answers
// only the query shape brokk-prometheus sends (promql.ts) and refuses
// anything else, records every query, and serves /forecast from rows given
// by the test.
import type { FetchLike } from "@brokk/integration-api";

export interface FakeSeries {
  metric: string;
  labels: Record<string, string>;
  /** The value at Unix second `t`, or undefined for no sample. */
  value: (t: number) => number | undefined;
}

export interface FakeOptions {
  series: FakeSeries[];
  forecast?: Record<string, unknown[]> | "down";
  prometheusDown?: boolean;
}

export interface Fake {
  fetch: FetchLike;
  queries: string[];
  forecastCalls: string[];
  options: FakeOptions;
}

export const PROMETHEUS = "http://prometheus.test:9090";

const SHAPE =
  /^max without \(instance, pod, job, service\) \(([a-zA-Z_:][a-zA-Z0-9_:]*)\{([^}]*)\}\)$/;

function parse(
  expr: string,
): { metric: string; matchers: Record<string, string> } | undefined {
  const m = SHAPE.exec(expr);
  if (!m) return undefined;
  const matchers: Record<string, string> = {};
  for (const part of (m[2] as string).split(", ")) {
    const kv = /^([a-zA-Z_][a-zA-Z0-9_]*)="([^"\\]*)"$/.exec(part);
    if (!kv) return undefined;
    matchers[kv[1] as string] = kv[2] as string;
  }
  return { metric: m[1] as string, matchers };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function createFake(options: FakeOptions): Fake {
  const queries: string[] = [];
  const forecastCalls: string[] = [];

  function matching(expr: string): FakeSeries[] {
    const p = parse(expr);
    if (!p) throw new Error(`unexpected query: ${expr}`);
    return options.series.filter(
      (s) =>
        s.metric === p.metric &&
        Object.entries(p.matchers).every(([k, v]) => s.labels[k] === v),
    );
  }

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/forecast") {
      forecastCalls.push(url.search);
      const f = options.forecast;
      if (f === undefined || f === "down") throw new TypeError("refused");
      return json(f[url.searchParams.get("location") ?? ""] ?? []);
    }
    if (`${url.protocol}//${url.host}` !== PROMETHEUS)
      throw new Error(`unexpected host ${url.host}`);
    if (options.prometheusDown) throw new TypeError("refused");
    if (url.pathname === "/-/ready") return new Response("ready");
    if (init?.method !== "POST") return json({ status: "error" }, 405);
    const params = new URLSearchParams(String(init.body ?? ""));
    const expr = params.get("query") ?? "";
    queries.push(expr);
    const found = matching(expr);
    if (url.pathname === "/api/v1/query") {
      const t = Number(params.get("time"));
      return json({
        status: "success",
        data: {
          resultType: "vector",
          result: found
            .map((s) => ({ s, v: s.value(t) }))
            .filter((x) => x.v !== undefined)
            .map((x) => ({ metric: x.s.labels, value: [t, String(x.v)] })),
        },
      });
    }
    if (url.pathname === "/api/v1/query_range") {
      const start = Number(params.get("start"));
      const end = Number(params.get("end"));
      const step = Number(params.get("step"));
      return json({
        status: "success",
        data: {
          resultType: "matrix",
          result: found.map((s) => {
            const values: [number, string][] = [];
            for (let t = start; t <= end; t += step) {
              const v = s.value(t);
              if (v !== undefined) values.push([t, String(v)]);
            }
            return { metric: s.labels, values };
          }),
        },
      });
    }
    return json({ status: "error" }, 404);
  };

  return { fetch, queries, forecastCalls, options };
}

/** The weather exporter's series for one location, with constant values. */
export function weatherSeries(
  location: string,
  at: number,
  over: Partial<Record<string, number | undefined>> = {},
): FakeSeries[] {
  const base: Record<string, number | undefined> = {
    weather_code: 2,
    temperature: 31.4,
    feels_like: 36.2,
    humidity: 62,
    dew_point: 23.1,
    rain_rate: 0,
    rain_chance: 10,
    rain_chance_6h: 40,
    uv: 7,
    wind: 9.5,
    gusts: 21,
    wind_direction: 180,
    aqi_thai: 48,
    aqi_us: 61,
    pm25: 24.5,
    pm25_model: 30,
    weather_time: at - 600,
    air_time: at - 1800,
    model_air_time: at - 300,
    up_weather: 1,
    up_air4thai: 1,
    ...over,
  };
  const L = { location, location_label: location, instance: "10.0.0.1:9100" };
  const om = { ...L, source: "open-meteo" };
  const a4t = { ...L, source: "air4thai", station: "bkp116t" };
  const k = (key: string) => () => base[key];
  return [
    { metric: "outdoor_weather_code", labels: om, value: k("weather_code") },
    {
      metric: "outdoor_temperature_celsius",
      labels: om,
      value: k("temperature"),
    },
    {
      metric: "outdoor_feels_like_celsius",
      labels: om,
      value: k("feels_like"),
    },
    {
      metric: "outdoor_relative_humidity_percent",
      labels: om,
      value: k("humidity"),
    },
    { metric: "outdoor_dew_point_celsius", labels: om, value: k("dew_point") },
    {
      metric: "outdoor_precipitation_rate_mm_per_hour",
      labels: om,
      value: k("rain_rate"),
    },
    {
      metric: "outdoor_precipitation_probability_percent",
      labels: om,
      value: k("rain_chance"),
    },
    {
      metric: "outdoor_precipitation_probability_max_percent",
      labels: { ...om, window: "6h" },
      value: k("rain_chance_6h"),
    },
    { metric: "outdoor_uv_index", labels: om, value: k("uv") },
    { metric: "outdoor_wind_speed_kmh", labels: om, value: k("wind") },
    { metric: "outdoor_wind_gust_kmh", labels: om, value: k("gusts") },
    {
      metric: "outdoor_wind_direction_degrees",
      labels: om,
      value: k("wind_direction"),
    },
    {
      metric: "outdoor_aqi",
      labels: { ...a4t, index: "tha_pcd" },
      value: k("aqi_thai"),
    },
    {
      metric: "outdoor_aqi",
      labels: { ...om, index: "us_aqi" },
      value: k("aqi_us"),
    },
    { metric: "outdoor_pm25_ugm3", labels: a4t, value: k("pm25") },
    { metric: "outdoor_pm25_ugm3", labels: om, value: k("pm25_model") },
    {
      metric: "outdoor_observation_timestamp_seconds",
      labels: { ...om, kind: "weather" },
      value: k("weather_time"),
    },
    {
      metric: "outdoor_observation_timestamp_seconds",
      labels: { ...a4t, kind: "air_quality" },
      value: k("air_time"),
    },
    {
      metric: "outdoor_observation_timestamp_seconds",
      labels: { ...om, kind: "air_quality" },
      value: k("model_air_time"),
    },
    {
      metric: "outdoor_source_up",
      labels: { location, source: "open-meteo-weather" },
      value: k("up_weather"),
    },
    {
      metric: "outdoor_source_up",
      labels: { location, source: "air4thai" },
      value: k("up_air4thai"),
    },
  ];
}
