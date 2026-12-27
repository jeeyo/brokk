// Phase 12: Prometheus instances in brokk-core: the config part and its
// instance file, the registry entries under each instance's prefix, and the
// read tools built from the file.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  prometheusDeclaration,
  type FetchLike,
  type PrometheusInstance,
} from "@brokk/integration-api";
import { ConfigError, loadConfig, type Env } from "../config.js";
import { memoryGrantReader } from "./grants.js";
import {
  Registry,
  integrationsFromConfig,
  setIntegrationReader,
  type IntegrationReader,
} from "./registry.js";
import type { HeartbeatReader } from "./connection.js";
import {
  prometheusDescription,
  prometheusInZone,
  prometheusTools,
} from "../tools/prometheus-read.js";
import { ToolError, type ToolCall } from "../tools/types.js";
import type { Q } from "../runs/sql.js";

const TOKEN = "cd".repeat(32);
const USER = "00000000-0000-4000-8000-000000000001";
const BOT = "22222222-2222-4222-8222-222222222222";

const INSTANCE = {
  name: "weather",
  title: "Weather",
  description: "Outdoor weather. Read only.",
  metricPrefixes: ["outdoor_"],
  locationLabel: "location",
  locations: { chatuchak: "Chatuchak, Bangkok", phitsanulok: "Phitsanulok" },
  signals: {
    temperature: {
      metric: "outdoor_temperature_celsius",
      unit: "°C",
      help: "Air temperature at 2 m",
    },
    condition: {
      metric: "outdoor_weather_code",
      kind: "wmo_code",
      unit: "",
      help: "Weather condition",
    },
  },
  forecast: {
    url: "http://exporter.test:9100/forecast",
    locationParam: "location",
    fields: { temperature: "temperature", weather_code: "condition" },
  },
};

const base: Env = {
  BROKK_DATABASE_URL: "postgres://brokk:pw@localhost:5432/brokk",
  BROKK_PUBLIC_URL: "https://brokk.example.test",
  BROKK_SESSION_KEY: "ab".repeat(32),
  BROKK_OIDC_ISSUER: "https://login.example.test",
  BROKK_OIDC_CLIENT_ID: "brokk",
  BROKK_OIDC_CLIENT_SECRET: "secret",
  BROKK_OWNER_SUBJECT: "owner-subject",
};

function file(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "brokk-prom-"));
  const path = join(dir, "instances.json");
  writeFileSync(
    path,
    typeof content === "string" ? content : JSON.stringify(content),
  );
  return path;
}

function env(path: string): Env {
  return {
    ...base,
    BROKK_FEATURES: "prometheus",
    BROKK_PROMETHEUS_URL: "http://brokk-prometheus.test:8080/",
    BROKK_PROMETHEUS_API_TOKEN: TOKEN,
    BROKK_PROMETHEUS_INSTANCES_FILE: path,
  };
}

function configError(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error("expected a ConfigError");
}

const noHeartbeats: HeartbeatReader = {
  between: async () => [],
  latestAtOrBefore: async () => undefined,
  latestPerAccount: async () => new Map(),
};

afterEach(() => setIntegrationReader(undefined));

describe("the prometheus part", () => {
  it("reads and checks the instance file", () => {
    const config = loadConfig(env(file([INSTANCE])));
    expect(config.prometheusInstances?.map((i) => i.name)).toEqual(["weather"]);
  });

  it("stops the start on a wrong or missing file, naming the setting", () => {
    for (const content of [
      "not json",
      [{ ...INSTANCE, adminOnly: true }],
      [{ ...INSTANCE, metricPrefixes: ["node_"] }],
    ]) {
      const err = configError(() => loadConfig(env(file(content))));
      expect(err.setting).toBe("BROKK_PROMETHEUS_INSTANCES_FILE");
    }
    expect(
      configError(() => loadConfig(env("/nonexistent/instances.json"))).setting,
    ).toBe("BROKK_PROMETHEUS_INSTANCES_FILE");
    expect(
      configError(() => loadConfig({ ...base, BROKK_FEATURES: "prometheus" }))
        .setting,
    ).toBe("BROKK_PROMETHEUS_URL");
  });

  it("reads no file with the part off", () => {
    expect(loadConfig(base).prometheusInstances).toBeUndefined();
  });
});

describe("registry entries", () => {
  it("reach brokk-prometheus under each instance's prefix, and check its declaration", async () => {
    const config = loadConfig(env(file([INSTANCE])));
    const instance = config.prometheusInstances?.[0] as PrometheusInstance;
    const calls: string[] = [];
    const fetch: FetchLike = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${TOKEN}`,
      );
      const body = url.endsWith("/v1/capabilities")
        ? prometheusDeclaration(instance)
        : { result: { location: "chatuchak", values: {} } };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const entries = integrationsFromConfig(config, fetch);
    expect(entries.map((e) => e.name)).toEqual(["weather"]);
    const registry = new Registry({
      integrations: entries,
      heartbeats: noHeartbeats,
    });
    await registry.checkDeclarations();
    expect(registry.declarationState("weather")).toBe("matches");
    await registry.read("weather", USER, "now", { location: "chatuchak" });
    expect(calls).toEqual([
      "GET http://brokk-prometheus.test:8080/i/weather/v1/capabilities",
      `POST http://brokk-prometheus.test:8080/i/weather/v1/accounts/${USER}/reads/now`,
    ]);
  });

  it("refuses reads while the served declaration differs from the file", async () => {
    const config = loadConfig(env(file([INSTANCE])));
    const instance = config.prometheusInstances?.[0] as PrometheusInstance;
    const fetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          ...prometheusDeclaration(instance),
          reads: prometheusDeclaration(instance).reads.slice(0, 1),
        }),
      );
    const registry = new Registry({
      integrations: integrationsFromConfig(config, fetch),
      heartbeats: noHeartbeats,
    });
    await expect(
      registry.read("weather", USER, "now", { location: "chatuchak" }),
    ).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("read tools", () => {
  const instance = loadConfig(env(file([INSTANCE])))
    .prometheusInstances?.[0] as PrometheusInstance;

  it("are offered only for an instance this process serves", () => {
    expect(prometheusTools([instance], ["weather"]).map((t) => t.name)).toEqual(
      ["read_weather_now", "read_weather_history", "read_weather_forecast"],
    );
    expect(prometheusTools([instance], ["line"])).toEqual([]);
  });

  it("tell the model every signal and location from the file", () => {
    const d = prometheusDescription(instance, "now");
    expect(d).toContain("temperature: Air temperature at 2 m (°C)");
    expect(d).toContain("condition: Weather condition, also given in words");
    expect(d).toContain("chatuchak (Chatuchak, Bangkok)");
    expect(d).toContain("stale");
    const [, history] = prometheusTools([instance], ["weather"]);
    expect(history?.inputSchema.properties["signal"]).toEqual({
      type: "string",
      enum: ["temperature", "condition"],
    });
  });

  it("write every time in the platform zone", () => {
    expect(
      prometheusInZone(
        {
          values: {
            temperature: { value: 31, observedAt: "2026-12-20T06:50:00.000Z" },
          },
          hours: [{ time: "2026-12-20T07:00:00.000Z", temperature: 30 }],
          locationName: "2026-12-20T07:00:00Z is not a time key",
        },
        "Asia/Bangkok",
      ),
    ).toEqual({
      values: {
        temperature: { value: 31, observedAt: "2026-12-20T13:50:00+07:00" },
      },
      hours: [{ time: "2026-12-20T14:00:00+07:00", temperature: 30 }],
      locationName: "2026-12-20T07:00:00Z is not a time key",
    });
  });

  function call(grants: Record<string, string[]>): ToolCall {
    const q = (async () => [{ user_id: USER }]) as unknown as Q;
    return {
      run: {
        runId: "r",
        botId: BOT,
        mode: "owner",
        sessionId: null,
        conversationId: null,
        handoffRequestId: null,
      },
      ctx: {
        grants: memoryGrantReader({ [BOT]: grants }),
        config: { timeZone: "Asia/Bangkok" },
      },
      q,
    } as unknown as ToolCall;
  }

  it("read through the registry for the bot's user, with the read grant", async () => {
    const seen: unknown[] = [];
    const reader: IntegrationReader = async (
      integration,
      account,
      name,
      input,
    ) => {
      seen.push([integration, account, name, input]);
      return { location: "chatuchak", values: {} } as never;
    };
    setIntegrationReader(reader);
    const [now] = prometheusTools([instance], ["weather"]);
    const out = await now?.run(
      { location: "chatuchak" },
      call({ weather: ["read"] }),
    );
    expect(out?.items).toEqual([{ location: "chatuchak", values: {} }]);
    expect(seen).toEqual([["weather", USER, "now", { location: "chatuchak" }]]);
    await expect(
      now?.run({ location: "chatuchak" }, call({})),
    ).rejects.toMatchObject({ code: "not_granted" });
  });

  it("turn a refused input and an unreachable service into tool errors", async () => {
    const { IntegrationError } = await import("@brokk/integration-api");
    const [now] = prometheusTools([instance], ["weather"]);
    setIntegrationReader(async () => {
      throw new IntegrationError("bad_input", "location");
    });
    const bad = await now
      ?.run({ location: "x" }, call({ weather: ["read"] }))
      .catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(ToolError);
    expect((bad as ToolError).text).toBe("bad_input:location");
    setIntegrationReader(async () => {
      throw new IntegrationError("upstream_unavailable");
    });
    await expect(
      now?.run({ location: "chatuchak" }, call({ weather: ["read"] })),
    ).rejects.toMatchObject({ code: "integration_unavailable" });
  });
});
