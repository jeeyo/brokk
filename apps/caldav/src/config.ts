// brokk-caldav's settings, read from the environment by main.ts. A missing
// or wrong required setting stops the process with exit code 64, naming the
// setting (never its value).
import { isValidZone } from "./zone.js";

export type Env = Readonly<Record<string, string | undefined>>;

export const EXIT_CONFIG = 64;

export interface Settings {
  apiToken: string;
  radicaleUrl: string;
  /** Holds each account's web sign-in (accounts/<id>/login.json, 0600). */
  stateDir: string;
  eventsCollection: string;
  tasksCollection: string;
  timeoutMs: number;
  healthSeconds: number;
  timeZone: string;
  port: number;
  otlpEndpoint: string | undefined;
}

export const DEFAULTS = {
  stateDir: "/state",
  eventsCollection: "brokk-events",
  tasksCollection: "brokk-tasks",
  timeoutMs: 5000,
  healthSeconds: 30,
  timeZone: "Asia/Bangkok",
  port: 8080,
} as const;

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
  const v = env[name]?.trim();
  if (!v) throw new SettingsError(name, "is required");
  return v;
}

function optional(env: Env, name: string): string | undefined {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

function wholeNumber(env: Env, name: string, def: number, max: number) {
  const v = optional(env, name);
  if (v === undefined) return def;
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new SettingsError(name, `must be a whole number from 1 to ${max}`);
  }
  return n;
}

/** One path segment: letters, digits, "-", "_" and ".", not starting with ".". */
/** One path segment: a collection name, or a Radicale user name used as its principal. */
export const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

function segment(env: Env, name: string, def: string): string {
  const v = optional(env, name) ?? def;
  if (!SEGMENT.test(v)) {
    throw new SettingsError(
      name,
      "must be one path segment of letters, digits, '-', '_' or '.'",
    );
  }
  return v;
}

export function loadSettings(env: Env): Settings {
  const apiToken = required(env, "BROKK_CALDAV_API_TOKEN");
  if (!/^[0-9a-fA-F]{64,}$/.test(apiToken)) {
    throw new SettingsError(
      "BROKK_CALDAV_API_TOKEN",
      "must be hex, at least 64 characters",
    );
  }
  const radicaleUrl = required(env, "BROKK_RADICALE_URL");
  let url: URL;
  try {
    url = new URL(radicaleUrl);
  } catch {
    throw new SettingsError("BROKK_RADICALE_URL", "must be an http(s) address");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SettingsError("BROKK_RADICALE_URL", "must be an http(s) address");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new SettingsError(
      "BROKK_RADICALE_URL",
      "must not hold a user, password, query or fragment",
    );
  }
  const timeZone = optional(env, "BROKK_TIME_ZONE") ?? DEFAULTS.timeZone;
  if (!isValidZone(timeZone)) {
    throw new SettingsError("BROKK_TIME_ZONE", "must be an IANA time zone");
  }
  const eventsCollection = segment(
    env,
    "BROKK_CALDAV_EVENTS_COLLECTION",
    DEFAULTS.eventsCollection,
  );
  const tasksCollection = segment(
    env,
    "BROKK_CALDAV_TASKS_COLLECTION",
    DEFAULTS.tasksCollection,
  );
  if (eventsCollection === tasksCollection) {
    throw new SettingsError(
      "BROKK_CALDAV_TASKS_COLLECTION",
      "must differ from BROKK_CALDAV_EVENTS_COLLECTION",
    );
  }
  return {
    apiToken,
    radicaleUrl: radicaleUrl.replace(/\/+$/, ""),
    stateDir: optional(env, "BROKK_CALDAV_STATE_DIR") ?? DEFAULTS.stateDir,
    eventsCollection,
    tasksCollection,
    timeoutMs: wholeNumber(
      env,
      "BROKK_RADICALE_TIMEOUT_MS",
      DEFAULTS.timeoutMs,
      9_000,
    ),
    healthSeconds: wholeNumber(
      env,
      "BROKK_CALDAV_HEALTH_SECONDS",
      DEFAULTS.healthSeconds,
      3_600,
    ),
    timeZone,
    port: wholeNumber(env, "BROKK_CALDAV_PORT", DEFAULTS.port, 65_535),
    otlpEndpoint: optional(env, "OTEL_EXPORTER_OTLP_ENDPOINT"),
  };
}
