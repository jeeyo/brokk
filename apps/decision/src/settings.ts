// brokk-decision's settings, read from the environment by main.ts. A missing
// or wrong setting stops the process at start, naming the setting (never its
// value).

export type Env = Readonly<Record<string, string | undefined>>;

export interface Settings {
  /** The provider's address, without /v1. */
  providerUrl: string;
  /** The model to ask for, as the provider names it. */
  model: string;
  /** Sent as a bearer token; undefined for a provider without sign-in. */
  apiKey: string | undefined;
  /** Each question to the provider gives up after this. */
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

function optional(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

function required(env: Env, name: string): string {
  const v = optional(env, name);
  if (v === undefined) throw new SettingsError(name, "is required");
  return v;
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
  const protocol = URL.canParse(v) ? new URL(v).protocol : "";
  if (protocol !== "http:" && protocol !== "https:")
    throw new SettingsError(name, "must be an http(s) address");
  return v.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export function loadSettings(env: Env): Settings {
  return {
    providerUrl: url(env, "BROKK_DECISION_PROVIDER_URL"),
    model: required(env, "BROKK_DECISION_PROVIDER_MODEL"),
    apiKey: optional(env, "BROKK_DECISION_PROVIDER_API_KEY"),
    // Under brokk-core's own 120 seconds, so that a slow provider is counted
    // here and answered as unavailable rather than dropped.
    timeoutMs:
      int(env, "BROKK_DECISION_PROVIDER_TIMEOUT_SECONDS", 110, 600) * 1000,
    port: int(env, "BROKK_PORT", 8080, 65_535),
    otlpEndpoint: optional(env, "OTEL_EXPORTER_OTLP_ENDPOINT"),
  };
}
