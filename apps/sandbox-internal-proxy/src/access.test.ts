import { describe, expect, it } from "vitest";
import { listed, parseTarget, tokenOf } from "./access.js";
import { loadSettings, SettingsError } from "./config.js";
import { BOT, TOKEN, basic } from "./test-support.js";

describe("parseTarget", () => {
  it("takes a hostname on port 443, lower-cased", () => {
    expect(parseTarget("Home.Example.Test:443")).toEqual({
      host: "home.example.test",
      port: 443,
    });
  });
  it("refuses another port before looking at the host", () => {
    expect(parseTarget("home.example.test:80")).toEqual({
      refused: "bad_port",
    });
    expect(parseTarget("10.0.0.1:80")).toEqual({ refused: "bad_port" });
  });
  it("refuses an IP address, a bad name or a missing port", () => {
    for (const t of [
      "10.0.0.1:443",
      "[::1]:443",
      "a..b:443",
      "-a.example.test:443",
      "x",
      undefined,
    ])
      expect(parseTarget(t)).toEqual({ refused: "bad_request" });
  });
});

describe("tokenOf", () => {
  it("reads sandbox:<64 hex> from Basic", () => {
    expect(tokenOf(basic(TOKEN))).toBe(TOKEN);
    expect(tokenOf(basic(TOKEN.toUpperCase()))).toBeUndefined();
    expect(tokenOf(basic(TOKEN, "other"))).toBeUndefined();
    expect(tokenOf(undefined)).toBeUndefined();
    expect(tokenOf([basic(TOKEN)])).toBeUndefined();
  });
});

describe("listed", () => {
  it("matches exactly, no wildcard or suffix", () => {
    const a = { botId: BOT, hostnames: ["home.example.test"] };
    expect(listed(a, "home.example.test")).toBe(true);
    expect(listed(a, "x.home.example.test")).toBe(false);
    expect(listed(a, "example.test")).toBe(false);
  });
});

describe("settings", () => {
  const env = {
    BROKK_SANDBOX_INTERNAL_PROXY_DATABASE_URL:
      "postgres://brokk_home_proxy:x@db.example.test/brokk",
    BROKK_SANDBOX_INTERNAL_PROXY_UPSTREAM:
      "traefik.traefik.svc.cluster.local:443",
  };
  it("reads the defaults", () => {
    expect(loadSettings(env)).toEqual({
      databaseUrl: env.BROKK_SANDBOX_INTERNAL_PROXY_DATABASE_URL,
      upstream: { host: "traefik.traefik.svc.cluster.local", port: 443 },
      port: 3128,
      otlpEndpoint: undefined,
    });
  });
  it("names a missing or wrong setting", () => {
    expect(() => loadSettings({})).toThrow(SettingsError);
    expect(() =>
      loadSettings({ ...env, BROKK_SANDBOX_INTERNAL_PROXY_UPSTREAM: "nope" }),
    ).toThrow(/BROKK_SANDBOX_INTERNAL_PROXY_UPSTREAM/);
    expect(() =>
      loadSettings({ ...env, BROKK_SANDBOX_INTERNAL_PROXY_PORT: "0" }),
    ).toThrow(/BROKK_SANDBOX_INTERNAL_PROXY_PORT/);
  });
});
