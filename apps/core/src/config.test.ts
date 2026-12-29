import { describe, expect, it } from "vitest";
import {
  ConfigError,
  loadConfig,
  pushConfig,
  runsConfig,
  type Env,
} from "./config.js";

const base: Env = {
  BROKK_DATABASE_URL: "postgres://brokk:pw@localhost:5432/brokk",
  BROKK_PUBLIC_URL: "https://brokk.example.test",
  BROKK_SESSION_KEY: "ab".repeat(32),
  BROKK_OIDC_ISSUER: "https://login.example.test",
  BROKK_OIDC_CLIENT_ID: "brokk",
  BROKK_OIDC_CLIENT_SECRET: "secret",
  BROKK_OWNER_SUBJECT: "owner-subject",
};

function errorOf(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error("expected a ConfigError");
}

describe("loadConfig", () => {
  it("starts with BROKK_FEATURES empty and no LINE, calendar, push or sandbox setting", () => {
    const config = loadConfig({ ...base, BROKK_FEATURES: "" });
    expect(config.features.size).toBe(0);
    expect(config.port).toBe(8080);
    expect(config.timeZone).toBe("Asia/Bangkok");
    expect(config.publicOrigin).toBe("https://brokk.example.test");
  });

  it("starts with BROKK_FEATURES unset", () => {
    expect(loadConfig(base).features.size).toBe(0);
  });

  it("stops with BROKK_FEATURES=line and no LINE address, naming the setting", () => {
    const err = errorOf(() => loadConfig({ ...base, BROKK_FEATURES: "line" }));
    expect(err.setting).toBe("BROKK_LINE_URL");
    expect(err.message).toContain("BROKK_LINE_URL");
  });

  it("starts with BROKK_FEATURES=line when the LINE address and token are set", () => {
    const config = loadConfig({
      ...base,
      BROKK_FEATURES: "line",
      BROKK_LINE_URL: "http://brokk-line:8080",
      BROKK_LINE_API_TOKEN: "ef".repeat(32),
    });
    expect([...config.features]).toEqual(["line"]);
    expect(config.featureSettings["BROKK_LINE_API_TOKEN"]).toBe(
      "ef".repeat(32),
    );
  });

  it("stops with BROKK_FEATURES=line and no LINE token, naming the setting", () => {
    const err = errorOf(() =>
      loadConfig({
        ...base,
        BROKK_FEATURES: "line",
        BROKK_LINE_URL: "http://brokk-line:8080",
      }),
    );
    expect(err.setting).toBe("BROKK_LINE_API_TOKEN");
  });

  it("refuses a short or non-hex LINE token", () => {
    for (const token of ["abcd", "zz".repeat(32)]) {
      const err = errorOf(() =>
        loadConfig({
          ...base,
          BROKK_FEATURES: "line",
          BROKK_LINE_URL: "http://brokk-line:8080",
          BROKK_LINE_API_TOKEN: token,
        }),
      );
      expect(err.setting).toBe("BROKK_LINE_API_TOKEN");
    }
  });

  it("names each missing always-required setting", () => {
    for (const name of Object.keys(base)) {
      const env = { ...base, [name]: undefined };
      expect(errorOf(() => loadConfig(env)).setting).toBe(name);
    }
  });

  it("refuses an unknown feature name", () => {
    expect(
      errorOf(() => loadConfig({ ...base, BROKK_FEATURES: "lines" })).setting,
    ).toBe("BROKK_FEATURES");
  });

  it("refuses a short session key", () => {
    expect(
      errorOf(() => loadConfig({ ...base, BROKK_SESSION_KEY: "abcd" })).setting,
    ).toBe("BROKK_SESSION_KEY");
  });

  it("needs no harness setting with runs off, and names the first missing one with runs on", () => {
    expect(runsConfig(loadConfig(base))).toBeUndefined();
    const err = errorOf(() => loadConfig({ ...base, BROKK_FEATURES: "runs" }));
    expect(err.setting).toBe("BROKK_HARNESS_URL");
  });

  it("reads the run settings with their defaults", () => {
    const config = loadConfig({
      ...base,
      BROKK_FEATURES: "runs",
      BROKK_HARNESS_URL: "http://brokk-harness:4096",
      BROKK_HARNESS_PASSWORD: "pw",
      BROKK_HARNESS_WORKSPACE_URL: "http://brokk-harness:8090",
      BROKK_HARNESS_WORKSPACE_TOKEN: "cd".repeat(32),
      BROKK_TOOL_SERVER_URL: "http://brokk-core:8081/mcp",
      BROKK_RUN_MESSAGE_LIMIT: "250",
    });
    const runs = runsConfig(config);
    expect(runs).toMatchObject({
      toolServerPort: 8081,
      deadlineSeconds: 1800,
      messageLimit: 250,
      toolCallLimit: 60,
      checkpointTurns: 40,
      lateArrivalMinutes: 10,
      requestExpiryDays: 7,
      pauseAfterFailures: 3,
      timerSpreadSeconds: 120,
      botDefaultsDir: "/app/bots",
      timeZone: "Asia/Bangkok",
    });
    expect(() =>
      loadConfig({
        ...base,
        BROKK_FEATURES: "runs",
        BROKK_RUN_MESSAGE_LIMIT: "-1",
      }),
    ).toThrow(ConfigError);
  });
});

describe("push settings (Phase 6)", () => {
  const push: Env = {
    ...base,
    BROKK_FEATURES: "push",
    BROKK_PUSH_VAPID_PUBLIC_KEY: "BPub_key-1",
    BROKK_PUSH_VAPID_PRIVATE_KEY: "priv_key-2",
  };

  it("needs both keys, and defaults the subject to the public address", () => {
    expect(
      errorOf(() => loadConfig({ ...base, BROKK_FEATURES: "push" })).setting,
    ).toBe("BROKK_PUSH_VAPID_PUBLIC_KEY");
    const c = must(pushConfig(loadConfig(push)));
    expect(c).toEqual({
      publicKey: "BPub_key-1",
      privateKey: "priv_key-2",
      subject: "https://brokk.example.test",
      disconnectMinutes: 10,
      timeoutMs: 10_000,
      testTransportUrl: undefined,
    });
    expect(pushConfig(loadConfig(base))).toBeUndefined();
  });

  it("refuses an http: public address without a subject, and a bad subject", () => {
    expect(
      errorOf(() =>
        loadConfig({ ...push, BROKK_PUBLIC_URL: "http://localhost:8080" }),
      ).setting,
    ).toBe("BROKK_PUSH_SUBJECT");
    expect(
      loadConfig({
        ...push,
        BROKK_PUBLIC_URL: "http://localhost:8080",
        BROKK_PUSH_SUBJECT: "mailto:owner@example.test",
      }).features.has("push"),
    ).toBe(true);
    expect(
      errorOf(() =>
        loadConfig({ ...push, BROKK_PUSH_SUBJECT: "http://x.example.test" }),
      ).setting,
    ).toBe("BROKK_PUSH_SUBJECT");
    expect(
      errorOf(() =>
        loadConfig({ ...push, BROKK_PUSH_VAPID_PRIVATE_KEY: "a b" }),
      ).setting,
    ).toBe("BROKK_PUSH_VAPID_PRIVATE_KEY");
  });

  it("reads the image limits of the runs part", () => {
    const runs = {
      ...base,
      BROKK_FEATURES: "runs",
      BROKK_HARNESS_URL: "http://h.example.test",
      BROKK_HARNESS_PASSWORD: "pw",
      BROKK_HARNESS_WORKSPACE_URL: "http://h.example.test:8090",
      BROKK_HARNESS_WORKSPACE_TOKEN: "ab".repeat(32),
      BROKK_TOOL_SERVER_URL: "http://c.example.test:8081/mcp",
    };
    expect(must(runsConfig(loadConfig(runs)))).toMatchObject({
      viewImageMaxBytes: 5_242_880,
      viewImagePerRun: 8,
    });
    expect(
      must(runsConfig(loadConfig({ ...runs, BROKK_VIEW_IMAGE_PER_RUN: "2" })))
        .viewImagePerRun,
    ).toBe(2);
  });
});

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error("missing");
  return v;
}

describe("Phase 8 settings", () => {
  it("defaults the retention job and leaves the run page's links unset", () => {
    const config = loadConfig(base);
    expect(config.retention).toEqual({ days: 365, time: "03:30", batch: 5000 });
    expect(config.traceUrlTemplate).toBeUndefined();
    expect(config.logsUrlTemplate).toBeUndefined();
  });

  it("reads the retention settings and the link templates", () => {
    const config = loadConfig({
      ...base,
      BROKK_RETENTION_DAYS: "30",
      BROKK_RETENTION_TIME: "04:15",
      BROKK_RETENTION_BATCH: "100",
      BROKK_TRACE_URL_TEMPLATE: "https://grafana.example.test/trace/{traceId}",
      BROKK_LOGS_URL_TEMPLATE: "https://grafana.example.test/logs?q={traceId}",
    });
    expect(config.retention).toEqual({ days: 30, time: "04:15", batch: 100 });
    expect(config.traceUrlTemplate).toBe(
      "https://grafana.example.test/trace/{traceId}",
    );
  });

  it("refuses a bad time, a zero batch and a template without {traceId}", () => {
    expect(
      errorOf(() => loadConfig({ ...base, BROKK_RETENTION_TIME: "3:30" }))
        .setting,
    ).toBe("BROKK_RETENTION_TIME");
    expect(
      errorOf(() => loadConfig({ ...base, BROKK_RETENTION_BATCH: "0" }))
        .setting,
    ).toBe("BROKK_RETENTION_BATCH");
    expect(
      errorOf(() =>
        loadConfig({
          ...base,
          BROKK_TRACE_URL_TEMPLATE: "https://grafana.example.test/trace",
        }),
      ).setting,
    ).toBe("BROKK_TRACE_URL_TEMPLATE");
  });
});
