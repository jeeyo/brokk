// brokk-sandbox-internal-proxy's settings (Phase 7 addendum, "Settings"). A missing or
// wrong required setting stops the process with exit code 64, naming it.

export const EXIT_CONFIG = 64;

export interface Settings {
  databaseUrl: string;
  upstream: { host: string; port: number };
  port: number;
  otlpEndpoint: string | undefined;
}

export class SettingsError extends Error {
  constructor(
    readonly setting: string,
    problem: string,
  ) {
    super(`${setting} ${problem}`);
    this.name = "SettingsError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

function value(env: Env, name: string): string | undefined {
  const v = env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

function port(v: string, name: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new SettingsError(name, "must be a port number");
  return n;
}

export function loadSettings(env: Env): Settings {
  const db = value(env, "BROKK_SANDBOX_INTERNAL_PROXY_DATABASE_URL");
  if (!db)
    throw new SettingsError(
      "BROKK_SANDBOX_INTERNAL_PROXY_DATABASE_URL",
      "is not set",
    );
  try {
    const u = new URL(db);
    if (u.protocol !== "postgres:" && u.protocol !== "postgresql:")
      throw new Error();
  } catch {
    throw new SettingsError(
      "BROKK_SANDBOX_INTERNAL_PROXY_DATABASE_URL",
      "must be a postgres:// address",
    );
  }
  const up = value(env, "BROKK_SANDBOX_INTERNAL_PROXY_UPSTREAM");
  if (!up)
    throw new SettingsError(
      "BROKK_SANDBOX_INTERNAL_PROXY_UPSTREAM",
      "is not set",
    );
  const m = /^([A-Za-z0-9.-]+):(\d+)$/.exec(up);
  if (!m?.[1] || !m[2])
    throw new SettingsError(
      "BROKK_SANDBOX_INTERNAL_PROXY_UPSTREAM",
      "must be host:port",
    );
  const otlp = value(env, "OTEL_EXPORTER_OTLP_ENDPOINT");
  if (otlp) {
    try {
      new URL(otlp);
    } catch {
      throw new SettingsError(
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "must be an address",
      );
    }
  }
  return {
    databaseUrl: db,
    upstream: {
      host: m[1],
      port: port(m[2], "BROKK_SANDBOX_INTERNAL_PROXY_UPSTREAM"),
    },
    port: port(
      value(env, "BROKK_SANDBOX_INTERNAL_PROXY_PORT") ?? "3128",
      "BROKK_SANDBOX_INTERNAL_PROXY_PORT",
    ),
    otlpEndpoint: otlp,
  };
}
