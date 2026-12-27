// brokk-freshrss's settings, read from the environment by main.ts. A missing
// or wrong required setting stops the process at start, naming the setting
// (never its value).

export type Env = Readonly<Record<string, string | undefined>>;

export interface Settings {
  /** PostgreSQL address with no user or password. */
  databaseUrl: string;
  eventSourcePassword: string;
  /** The token brokk-core sends (hex, at least 64 characters). */
  apiToken: string;
  /** The FreshRSS Google Reader API, ending in /api/greader.php. */
  greaderUrl: string;
  /** Holds the sync position and the owner's sign-in (login.json, 0600). */
  stateDir: string;
  pollSeconds: number;
  /** How far back the first poll reaches when there is no saved position. */
  firstLookbackHours: number;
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
  const name = "BROKK_FRESHRSS_DATABASE_URL";
  let db: URL;
  try {
    db = new URL(required(env, name));
  } catch (err) {
    if (err instanceof SettingsError) throw err;
    throw new SettingsError(name, "must be a postgres:// address");
  }
  if (db.protocol !== "postgres:" && db.protocol !== "postgresql:") {
    throw new SettingsError(name, "must be a postgres:// address");
  }
  if (db.username || db.password) {
    throw new SettingsError(name, "must not hold a user or password");
  }
  const apiToken = required(env, "BROKK_FRESHRSS_API_TOKEN");
  if (!/^[0-9a-fA-F]{64,}$/.test(apiToken)) {
    throw new SettingsError(
      "BROKK_FRESHRSS_API_TOKEN",
      "must be hex, at least 64 characters",
    );
  }
  const eventSourcePassword = required(env, "BROKK_DB_EVENT_SOURCE_PASSWORD");
  if (!/^[0-9a-fA-F]{32,}$/.test(eventSourcePassword)) {
    throw new SettingsError(
      "BROKK_DB_EVENT_SOURCE_PASSWORD",
      "must be hex, at least 32 characters",
    );
  }
  return {
    databaseUrl: db.toString(),
    eventSourcePassword,
    apiToken,
    greaderUrl: url(env, "BROKK_FRESHRSS_GREADER_URL"),
    stateDir: optional(env, "BROKK_FRESHRSS_STATE_DIR") ?? "/state",
    pollSeconds: int(env, "BROKK_FRESHRSS_POLL_SECONDS", 120, 86_400),
    firstLookbackHours: int(
      env,
      "BROKK_FRESHRSS_FIRST_LOOKBACK_HOURS",
      24,
      720,
    ),
    port: int(env, "BROKK_PORT", 8080, 65_535),
    otlpEndpoint: optional(env, "OTEL_EXPORTER_OTLP_ENDPOINT"),
  };
}
