// Phase 12: the instance file, the queries, the three reads and the
// per-instance routes, against an in-memory Prometheus and exporter.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  IntegrationError,
  createIntegrationClient,
  parseInstances,
  prometheusDeclaration,
  readInstancesFile,
  wmoText,
  type PrometheusInstance,
} from "@brokk/integration-api";
import { createPrometheusApp } from "../src/app.js";
import { createPrometheusClient, pinned, selector } from "../src/promql.js";
import { loadSettings } from "../src/settings.js";
import { PROMETHEUS, createFake, weatherSeries, type Fake } from "./fake.js";

const FILE = new URL("./instances.json", import.meta.url).pathname;
const RAW = JSON.parse(readFileSync(FILE, "utf8")) as unknown[];
const WEATHER = readInstancesFile(FILE)[0] as PrometheusInstance;
const TOKEN = "ab".repeat(32);
const ACCOUNT = "0b6f1c1e-3f5a-4d6b-9c7e-2a1b3c4d5e6f";
const NOW = new Date("2026-12-20T07:00:00Z");
const NOW_S = NOW.getTime() / 1000;

/** `o[key][name]`, an object, for changing a copy of the file. */
function part(
  o: Record<string, unknown>,
  key: string,
  name: string,
): Record<string, unknown> {
  return (o[key] as Record<string, Record<string, unknown>>)[name] ?? {};
}

function clone(): Record<string, unknown> {
  return structuredClone(RAW[0]) as Record<string, unknown>;
}

function setup(over: Partial<Parameters<typeof createFake>[0]> = {}): {
  fake: Fake;
  client: ReturnType<typeof createIntegrationClient>;
  account: ReturnType<ReturnType<typeof createIntegrationClient>["forAccount"]>;
} {
  const fake = createFake({
    series: [
      ...weatherSeries("chatuchak", NOW_S),
      ...weatherSeries("lumpini", NOW_S, { temperature: 30.1 }),
    ],
    ...over,
  });
  const app = createPrometheusApp({
    instances: [WEATHER],
    apiToken: TOKEN,
    prometheus: createPrometheusClient({
      baseUrl: PROMETHEUS,
      fetch: fake.fetch,
      timeoutMs: 1000,
    }),
    fetch: fake.fetch,
    timeoutMs: 1000,
    now: () => NOW,
  });
  const client = createIntegrationClient({
    baseUrl: "http://brokk-prometheus.test:8080/i/weather",
    token: TOKEN,
    integration: "weather",
    fetch: (input, init) => app.handle(new Request(String(input), init)),
  });
  return { fake, client, account: client.forAccount(ACCOUNT) };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof IntegrationError)
      return err.field ? `${err.code}:${err.field}` : err.code;
    throw err;
  }
  throw new Error("expected a refusal");
}

describe("the instance file", () => {
  it("accepts the weather instance and declares its three reads", () => {
    expect(WEATHER.name).toBe("weather");
    expect(Object.keys(WEATHER.signals)).toHaveLength(14);
    const d = prometheusDeclaration(WEATHER);
    expect(d.capabilities).toEqual(["read"]);
    expect(d.login).toBe("none");
    expect(d.reads.map((r) => r.name)).toEqual(["now", "history", "forecast"]);
    expect(d.reads[1]?.input["signal"]?.values).toContain("pm25");
    expect(d.reads[1]?.input["signal"]?.values).not.toContain("pm25_model");
    expect(d.reads[0]?.input["location"]?.values).toEqual([
      "chatuchak",
      "lumpini",
      "phitsanulok",
    ]);
  });

  it.each([
    ["adminOnly", (o: Record<string, unknown>) => (o["adminOnly"] = true)],
    ["a reserved name", (o: Record<string, unknown>) => (o["name"] = "line")],
    ["an unknown field", (o: Record<string, unknown>) => (o["extra"] = 1)],
    [
      "a metric outside the prefixes",
      (o: Record<string, unknown>) =>
        (part(o, "signals", "uv").metric = "node_load1"),
    ],
    [
      "a match on the location label",
      (o: Record<string, unknown>) =>
        (part(o, "signals", "uv").match = { location: "x" }),
    ],
    [
      "a forecast field naming no signal",
      (o: Record<string, unknown>) =>
        (part(o, "forecast", "fields")["pm25"] = "pm25_model"),
    ],
    [
      "a freshness group naming no group",
      (o: Record<string, unknown>) =>
        (part(o, "signals", "uv").freshnessGroup = "nope"),
    ],
  ])("refuses %s", (_name, change) => {
    const o = clone();
    change(o);
    expect(() => parseInstances([o])).toThrow();
  });

  it("refuses two instances with one name, and an empty file", () => {
    expect(() => parseInstances([clone(), clone()])).toThrow(/named twice/);
    expect(() => parseInstances([])).toThrow();
  });
});

describe("queries", () => {
  it("are the Weather dashboard's shape", () => {
    expect(
      pinned("outdoor_temperature_celsius", { location: "chatuchak" }),
    ).toBe(
      'max without (instance, pod, job, service) (outdoor_temperature_celsius{location="chatuchak"})',
    );
    expect(
      selector("outdoor_aqi", {
        source: "air4thai",
        location: "x",
        index: "tha_pcd",
      }),
    ).toBe('outdoor_aqi{index="tha_pcd", location="x", source="air4thai"}');
    expect(selector("m", { a: 'q"\\' })).toBe('m{a="q\\"\\\\"}');
  });
});

describe("now", () => {
  it("gives every signal with its unit, time and freshness", async () => {
    const { account } = setup();
    const r = await account.read<{
      locationName: string;
      values: Record<string, Record<string, unknown>>;
    }>("now", { location: "chatuchak" });
    expect(r.locationName).toBe("Chatuchak, Bangkok");
    expect(Object.keys(r.values)).toHaveLength(14);
    expect(r.values["temperature"]).toEqual({
      value: 31.4,
      unit: "°C",
      observedAt: new Date((NOW_S - 600) * 1000).toISOString(),
      stale: false,
    });
    expect(r.values["condition"]).toMatchObject({
      value: 2,
      text: "Partly cloudy",
    });
    expect(r.values["pm25"]).toMatchObject({
      value: 24.5,
      observedAt: new Date((NOW_S - 1800) * 1000).toISOString(),
      stale: false,
    });
  });

  it("dates air quality by the station, not the model", async () => {
    const { account } = setup({
      series: weatherSeries("chatuchak", NOW_S, {
        air_time: NOW_S - 3 * 3600,
        model_air_time: NOW_S - 60,
      }),
    });
    const r = await account.read<{
      values: Record<string, Record<string, unknown>>;
    }>("now", { location: "chatuchak" });
    expect(r.values["pm25"]?.["stale"]).toBe(true);
    expect(r.values["temperature"]?.["stale"]).toBe(false);
  });

  it("marks values stale when the source's last poll failed", async () => {
    const { account } = setup({
      series: weatherSeries("chatuchak", NOW_S, { up_weather: 0 }),
    });
    const r = await account.read<{
      values: Record<string, Record<string, unknown>>;
    }>("now", { location: "chatuchak" });
    expect(r.values["temperature"]?.["stale"]).toBe(true);
    expect(r.values["aqi_thai"]?.["stale"]).toBe(false);
  });

  it("says no_reading when the station has none, with no model fallback", async () => {
    const { account } = setup({
      series: weatherSeries("chatuchak", NOW_S, {
        pm25: undefined,
        aqi_thai: undefined,
      }),
    });
    const r = await account.read<{
      values: Record<string, Record<string, unknown>>;
    }>("now", { location: "chatuchak" });
    expect(r.values["pm25"]).toEqual({
      value: null,
      unit: "µg/m³",
      reason: "no_reading",
    });
  });

  it("refuses a location outside the enum before any query", async () => {
    const { account, fake } = setup();
    expect(await refusal(account.read("now", { location: "tokyo" }))).toBe(
      "bad_input:location",
    );
    expect(fake.queries).toEqual([]);
  });

  it("answers upstream_unavailable when Prometheus is down", async () => {
    const { account } = setup({ prometheusDown: true });
    expect(await refusal(account.read("now", { location: "chatuchak" }))).toBe(
      "upstream_unavailable",
    );
  });
});

describe("history", () => {
  const read = (a: ReturnType<typeof setup>["account"], input: object) =>
    a.read<Record<string, unknown>>("history", {
      signal: "temperature",
      location: "chatuchak",
      ...input,
    });

  it("gives points no closer than 15 minutes and at most 96", async () => {
    const { account } = setup();
    const day = await read(account, {
      from: "2026-12-19T07:00:00Z",
      to: "2026-12-20T07:00:00Z",
    });
    expect(day["stepMinutes"]).toBe(15);
    expect((day["points"] as unknown[]).length).toBe(97);
    const hour = await read(account, {
      from: "2026-12-20T06:00:00Z",
      to: "2026-12-20T07:00:00Z",
    });
    expect(hour["stepMinutes"]).toBe(15);
    const week = await read(account, {
      from: "2026-12-13T07:00:00Z",
      to: "2026-12-20T07:00:00Z",
    });
    expect(week["stepMinutes"]).toBe(105);
    expect((week["points"] as unknown[]).length).toBeLessThanOrEqual(97);
  });

  it("summarises a window as avg, min or max with its time", async () => {
    const at = (t: number) => (t % 7200 === 0 ? 25 : 30);
    const { account } = setup({
      series: [
        {
          metric: "outdoor_temperature_celsius",
          labels: { location: "chatuchak", source: "open-meteo" },
          value: at,
        },
      ],
    });
    const from = "2026-12-20T03:00:00Z";
    const to = "2026-12-20T07:00:00Z";
    const min = await read(account, { from, to, summary: "min" });
    expect(min["value"]).toBe(25);
    expect(typeof min["at"]).toBe("string");
    expect((await read(account, { from, to, summary: "max" }))["value"]).toBe(
      30,
    );
    const avg = (await read(account, { from, to, summary: "avg" }))[
      "value"
    ] as number;
    expect(avg).toBeGreaterThan(29.9);
    expect(avg).toBeLessThan(30);
  });

  it("keeps to the 15 days Prometheus holds, and clamps `to` to now", async () => {
    const { account } = setup();
    expect(
      await refusal(
        read(account, {
          from: "2026-12-01T00:00:00Z",
          to: "2026-12-02T00:00:00Z",
        }),
      ),
    ).toBe("bad_input:from");
    expect(
      await refusal(
        read(account, {
          from: "2026-12-20T06:00:00Z",
          to: "2026-12-20T05:00:00Z",
        }),
      ),
    ).toBe("bad_input:to");
    const r = await read(account, {
      from: "2026-12-20T06:00:00Z",
      to: "2026-12-21T06:00:00Z",
    });
    expect(r["to"]).toBe(NOW.toISOString());
  });

  it("gives the condition as points only, with words", async () => {
    const { account } = setup();
    const input = {
      signal: "condition",
      location: "chatuchak",
      from: "2026-12-20T06:00:00Z",
      to: "2026-12-20T07:00:00Z",
    };
    expect(
      await refusal(account.read("history", { ...input, summary: "avg" })),
    ).toBe("bad_input:summary");
    const r = await account.read<{ points: Record<string, unknown>[] }>(
      "history",
      input,
    );
    expect(r.points[0]).toMatchObject({ value: 2, text: "Partly cloudy" });
  });
});

describe("forecast", () => {
  const rows = Array.from({ length: 48 }, (_, h) => ({
    time: new Date(NOW.getTime() + h * 3_600_000)
      .toISOString()
      .replace(".000Z", "+00:00"),
    temperature: 30 + (h % 5),
    rain: h === 5 ? 80 : 10,
    rain_mm: h === 5 ? 4.2 : 0,
    weather_code: h === 5 ? 63 : 1,
    pm25: 33,
    aqi_us: 90,
    aqi_tha: 70,
  }));

  it("gives the next 24 hours by signal name, without modelled air quality", async () => {
    const { account, fake } = setup({ forecast: { chatuchak: rows } });
    const r = await account.read<{
      hours: Record<string, unknown>[];
      units: Record<string, string>;
    }>("forecast", { location: "chatuchak" });
    expect(fake.forecastCalls).toEqual(["?location=chatuchak"]);
    expect(r.hours).toHaveLength(24);
    expect(r.hours[5]).toEqual({
      time: new Date(NOW.getTime() + 5 * 3_600_000).toISOString(),
      temperature: 30,
      rain_chance: 80,
      rain_rate: 4.2,
      condition: 63,
      conditionText: "Rain",
    });
    expect(JSON.stringify(r)).not.toMatch(/pm25|aqi/);
    expect(r.units["temperature"]).toBe("°C");
  });

  it("keeps to the window asked for, at most 48 hours ahead", async () => {
    const { account } = setup({ forecast: { chatuchak: rows } });
    const r = await account.read<{ hours: unknown[]; to: string }>("forecast", {
      location: "chatuchak",
      from: "2026-12-20T10:00:00Z",
      to: "2026-12-25T00:00:00Z",
    });
    expect(r.to).toBe(new Date(NOW.getTime() + 48 * 3_600_000).toISOString());
    expect(r.hours.length).toBe(45);
  });

  it("fails rather than look like a dry day when the exporter has nothing", async () => {
    expect(
      await refusal(
        setup({ forecast: "down" }).account.read("forecast", {
          location: "chatuchak",
        }),
      ),
    ).toBe("upstream_unavailable");
    expect(
      await refusal(
        setup({ forecast: { chatuchak: [] } }).account.read("forecast", {
          location: "chatuchak",
        }),
      ),
    ).toBe("upstream_unavailable");
  });
});

describe("the service", () => {
  it("serves each instance under its prefix, with its declaration", async () => {
    const { client } = setup();
    expect(await client.capabilities()).toEqual(prometheusDeclaration(WEATHER));
    expect((await client.forAccount(ACCOUNT).health()).state).toBe(
      "connecting",
    );
  });

  it("answers 404 for an instance it does not serve, and 401 without the token", async () => {
    const { fake } = setup();
    const app = createPrometheusApp({
      instances: [WEATHER],
      apiToken: TOKEN,
      prometheus: createPrometheusClient({
        baseUrl: PROMETHEUS,
        fetch: fake.fetch,
        timeoutMs: 1000,
      }),
      fetch: fake.fetch,
      timeoutMs: 1000,
    });
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect(
      (
        await app.handle(
          new Request("http://x/i/cluster/v1/capabilities", { headers: auth }),
        )
      ).status,
    ).toBe(404);
    expect(
      (await app.handle(new Request("http://x/i/weather/v1/capabilities")))
        .status,
    ).toBe(401);
    expect((await app.handle(new Request("http://x/healthz"))).status).toBe(
      200,
    );
    await app.start();
    app.stop();
    const health = await app.handle(
      new Request("http://x/i/weather/v1/health", { headers: auth }),
    );
    expect(((await health.json()) as { state: string }).state).toBe(
      "listening",
    );
  });

  it("only ever queries metrics in the instance file", async () => {
    const { account, fake } = setup({
      forecast: { chatuchak: [{ time: NOW.toISOString(), temperature: 1 }] },
    });
    await account.read("now", { location: "chatuchak" });
    for (const signal of Object.keys(WEATHER.signals))
      await account.read("history", {
        signal,
        location: "lumpini",
        from: "2026-12-20T05:00:00Z",
        to: "2026-12-20T07:00:00Z",
      });
    const allowed = new Set([
      ...Object.values(WEATHER.signals).map((s) => s.metric),
      WEATHER.freshness?.metric,
      WEATHER.freshness?.upMetric,
    ]);
    expect(fake.queries.length).toBeGreaterThan(20);
    for (const q of fake.queries) {
      const names = [...q.matchAll(/([a-zA-Z_:][a-zA-Z0-9_:]*)\{/g)].map(
        (m) => m[1],
      );
      expect(names).toHaveLength(1);
      expect(allowed.has(names[0])).toBe(true);
      expect(q).not.toMatch(/__name__|=~|!=/);
    }
  });
});

describe("words and settings", () => {
  it("maps every code the dashboard maps", () => {
    expect(wmoText(0)).toBe("Clear");
    expect(wmoText(99)).toBe("Thunderstorm, hail");
    expect(wmoText(42)).toBeUndefined();
  });

  it("needs the token and Prometheus's address", () => {
    expect(() => loadSettings({})).toThrow(/BROKK_PROMETHEUS_API_TOKEN/);
    expect(() => loadSettings({ BROKK_PROMETHEUS_API_TOKEN: TOKEN })).toThrow(
      /BROKK_PROMETHEUS_SERVER_URL/,
    );
    const s = loadSettings({
      BROKK_PROMETHEUS_API_TOKEN: TOKEN,
      BROKK_PROMETHEUS_SERVER_URL: "http://p:9090/",
    });
    expect(s.prometheusUrl).toBe("http://p:9090");
    expect(s.timeoutMs).toBe(8000);
  });
});
