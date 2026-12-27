// brokk-prometheus's settings, read from the environment by main.ts. A
// missing or wrong required setting stops the process at start, naming the
// setting (never its value).

export type Env = Readonly<Record<string, string | undefined>>;

export interface Settings {
  /** The token brokk-core sends (hex, at least 64 characters). */
  apiToken: string;
  /** Prometheus's HTTP API, e.g. http://kube-prometheus-stack-prometheus.monitoring.svc.cluster.local:9090 */
  prometheusUrl: string;
  /** The instance file (instances.json), mounted from a ConfigMap. */
  instancesFile: string;
  /** Each call to Prometheus or a forecast source gives up after this. */
  timeoutMs: number;
  port: number;
  otlpEndpoint: string | undefined;
}

export class SettingsError extends Error {
  override readonly name = "SettingsError";
  constructor(
    readonly setting: string,
    problem: string,
  ) {
    super(`${setting} ${problem}`);
  }
}

function required(env: Env, name: string): string {
  const v = env[name];
  if (v === undefined || v.trim() === "") {
    throw new SettingsError(name, "is required");
  }
  return v.trim();
}

function optional(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

function int(env: Env, name: string, fallback: number, max: number): number {
  const v = optional(env, name);
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v)) throw new SettingsError(name, "must be a whole number");
  const n = Number(v);
  if (n < 1 || n > max)
    throw new SettingsError(name, `must be between 1 and ${max}`);
  return n;
}

function url(env: Env, name: string): string {
  const v = required(env, name);
  try {
    const u = new URL(v);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
  } catch {
    throw new SettingsError(name, "must be an http(s) address");
  }
  return v.replace(/\/+$/, "");
}

export function loadSettings(env: Env): Settings {
  const apiToken = required(env, "BROKK_PROMETHEUS_API_TOKEN");
  if (!/^[0-9a-fA-F]{64,}$/.test(apiToken)) {
    throw new SettingsError(
      "BROKK_PROMETHEUS_API_TOKEN",
      "must be hex, at least 64 characters",
    );
  }
  return {
    apiToken,
    prometheusUrl: url(env, "BROKK_PROMETHEUS_SERVER_URL"),
    instancesFile:
      optional(env, "BROKK_PROMETHEUS_INSTANCES_FILE") ??
      "/etc/brokk-prometheus/instances.json",
    // Under brokk-core's 10-second client timeout, so a slow Prometheus is
    // answered with upstream_unavailable rather than a dropped call.
    timeoutMs: int(env, "BROKK_PROMETHEUS_TIMEOUT_MS", 8_000, 60_000),
    port: int(env, "BROKK_PORT", 8080, 65_535),
    otlpEndpoint: optional(env, "OTEL_EXPORTER_OTLP_ENDPOINT"),
  };
}
