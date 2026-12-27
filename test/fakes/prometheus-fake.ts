// A Prometheus HTTP API and a weather exporter's /forecast, for tests and the
// local stack (Phase 12 addendum, "Tests"). It answers only the query shape
// brokk-prometheus sends,
//
//   max without (instance, pod, job, service) (<metric>{<label>="<value>", …})
//
// with fixed readings for every location, records every query, and refuses
// any other query with a 400, so a test can prove which metrics were read.
//
//   POST /api/v1/query          query, time            a vector
//   POST /api/v1/query_range    query, start, end, step  a matrix
//   GET  /-/ready
//   GET  /forecast?location=    hourly rows (POST /fake/forecast sets them)
//
//   GET  /fake/state     { queries, forecastCalls }
//   POST /fake/forecast  { location, rows }
//   POST /fake/reset     no queries, no forecast rows
//
// Run directly (imports only Node's own modules):
//   PROMETHEUS_FAKE_PORT=19096 node prometheus-fake.ts

import type { Server } from "node:http";
import { serveHandler } from "./serve.ts";

const SHAPE =
  /^max without \(instance, pod, job, service\) \(([a-zA-Z_:][a-zA-Z0-9_:]*)\{([^}]*)\}\)$/;

/** A reading per metric, the same at every location. */
export const FAKE_READINGS: Readonly<Record<string, number>> = {
  outdoor_weather_code: 2,
  outdoor_temperature_celsius: 31.4,
  outdoor_feels_like_celsius: 36.2,
  outdoor_relative_humidity_percent: 62,
  outdoor_dew_point_celsius: 23.1,
  outdoor_precipitation_rate_mm_per_hour: 0,
  outdoor_precipitation_probability_percent: 10,
  outdoor_precipitation_probability_max_percent: 40,
  outdoor_uv_index: 7,
  outdoor_wind_speed_kmh: 9.5,
  outdoor_wind_gust_kmh: 21,
  outdoor_wind_direction_degrees: 180,
  outdoor_aqi: 48,
  outdoor_pm25_ugm3: 24.5,
  outdoor_source_up: 1,
};

export interface PrometheusFake {
  queries: string[];
  handle(request: Request): Promise<Response>;
  reset(): void;
  listen(port: number, host?: string): Promise<Server>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function createPrometheusFake(): PrometheusFake {
  const queries: string[] = [];
  const forecastCalls: string[] = [];
  const forecast = new Map<string, unknown[]>();

  /** The reading at Unix second `t`, or undefined for an unknown metric. */
  function reading(expr: string, t: number): number | undefined | "refused" {
    const m = SHAPE.exec(expr);
    if (!m) return "refused";
    const metric = m[1] as string;
    // Observation times: ten minutes ago, so nothing is stale.
    if (metric === "outdoor_observation_timestamp_seconds") return t - 600;
    return FAKE_READINGS[metric];
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/-/ready") return new Response("Prometheus is Ready.\n");
    if (path === "/forecast" && request.method === "GET") {
      const location = url.searchParams.get("location") ?? "";
      forecastCalls.push(location);
      return json(forecast.get(location) ?? []);
    }
    if (path === "/fake/state") return json({ queries, forecastCalls });
    if (path === "/fake/reset" && request.method === "POST") {
      queries.length = 0;
      forecastCalls.length = 0;
      forecast.clear();
      return json({ ok: true });
    }
    if (path === "/fake/forecast" && request.method === "POST") {
      const body = (await request.json()) as {
        location?: string;
        rows?: unknown[];
      };
      if (typeof body.location !== "string" || !Array.isArray(body.rows))
        return json({ error: "bad_input" }, 400);
      forecast.set(body.location, body.rows);
      return json({ ok: true });
    }
    if (
      request.method !== "POST" ||
      (path !== "/api/v1/query" && path !== "/api/v1/query_range")
    )
      return json({ status: "error", error: "not found" }, 404);

    const params = new URLSearchParams(await request.text());
    const expr = params.get("query") ?? "";
    queries.push(expr);
    if (path === "/api/v1/query") {
      const t = Number(params.get("time") ?? Date.now() / 1000);
      const v = reading(expr, t);
      if (v === "refused")
        return json({ status: "error", errorType: "bad_data" }, 400);
      return json({
        status: "success",
        data: {
          resultType: "vector",
          result:
            v === undefined ? [] : [{ metric: {}, value: [t, String(v)] }],
        },
      });
    }
    const start = Number(params.get("start"));
    const end = Number(params.get("end"));
    const step = Number(params.get("step"));
    if (!(step > 0) || end < start || (end - start) / step > 11_000)
      return json({ status: "error", errorType: "bad_data" }, 400);
    const values: [number, string][] = [];
    for (let t = start; t <= end; t += step) {
      const v = reading(expr, t);
      if (v === "refused")
        return json({ status: "error", errorType: "bad_data" }, 400);
      if (v !== undefined) values.push([t, String(v)]);
    }
    return json({
      status: "success",
      data: {
        resultType: "matrix",
        result: values.length ? [{ metric: {}, values }] : [],
      },
    });
  }

  return {
    queries,
    handle,
    reset() {
      queries.length = 0;
      forecastCalls.length = 0;
      forecast.clear();
    },
    listen(port, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        const server = serveHandler(handle, () => `http://${host}:${port}`);
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve(server);
        });
      });
    },
  };
}

if (import.meta.main) {
  const port = Number(process.env["PROMETHEUS_FAKE_PORT"] ?? 19096);
  const host = process.env["PROMETHEUS_FAKE_HOST"] ?? "127.0.0.1";
  await createPrometheusFake().listen(port, host);
  process.stdout.write(`prometheus-fake: listening on ${host}:${port}\n`);
}
