// brokk-line's settings, read from the environment by main.ts. A missing or
// wrong required setting stops the process at start, naming the setting
// (never its value).

export type Env = Readonly<Record<string, string | undefined>>;

export const DEVICES = [
  "ANDROIDSECONDARY",
  "ANDROID",
  "IOS",
  "IOSIPAD",
  "WATCHOS",
  "WEAROS",
  "DESKTOPWIN",
  "DESKTOPMAC",
] as const;
export type Device = (typeof DEVICES)[number];

/** Device types that would log the owner's LINE on a PC out (finding L1). */
export const REFUSED_DEVICES: readonly Device[] = ["DESKTOPWIN", "DESKTOPMAC"];

export const RECOVER_MODES = ["replay", "history", "off"] as const;

/**
 * live: always connected, as the LINE app is while open; LINE then stops
 * notifying the owner's phone. checkin (default): logged in but connected
 * only while brokk-core asks for what arrived (before a bot reads LINE and
 * before a timer run).
 */
export const LINE_MODES = ["checkin", "live"] as const;
export type LineMode = (typeof LINE_MODES)[number];
export type RecoverMode = (typeof RECOVER_MODES)[number];

export interface Settings {
  /** PostgreSQL address with no user or password. */
  databaseUrl: string;
  eventSourcePassword: string;
  apiToken: string;
  stateDir: string;
  mediaDir: string;
  device: Device;
  /** Empty: LINEJS's built-in version. */
  appVersion: string | undefined;
  mediaMaxBytes: number;
  recover: RecoverMode;
  mode: LineMode;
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

function positiveInt(name: string, value: string, max: number): number {
  if (!/^\d+$/.test(value)) {
    throw new SettingsError(name, "must be a whole number");
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0 || n > max) {
    throw new SettingsError(name, `must be between 1 and ${max}`);
  }
  return n;
}

export function loadSettings(env: Env): Settings {
  const databaseUrl = required(env, "BROKK_LINE_DATABASE_URL");
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new SettingsError(
      "BROKK_LINE_DATABASE_URL",
      "must be a postgres:// address",
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new SettingsError(
      "BROKK_LINE_DATABASE_URL",
      "must be a postgres:// address",
    );
  }
  if (url.username || url.password) {
    throw new SettingsError(
      "BROKK_LINE_DATABASE_URL",
      "must not hold a user or password",
    );
  }

  const eventSourcePassword = required(env, "BROKK_DB_EVENT_SOURCE_PASSWORD");

  const apiToken = required(env, "BROKK_LINE_API_TOKEN");
  if (!/^[0-9a-fA-F]+$/.test(apiToken) || apiToken.length < 64) {
    throw new SettingsError(
      "BROKK_LINE_API_TOKEN",
      "must be hex, at least 32 bytes (64 hex characters)",
    );
  }

  const deviceValue = optional(env, "BROKK_LINE_DEVICE") ?? "ANDROIDSECONDARY";
  if (!(DEVICES as readonly string[]).includes(deviceValue)) {
    throw new SettingsError(
      "BROKK_LINE_DEVICE",
      `must be one of ${DEVICES.filter((d) => !REFUSED_DEVICES.includes(d)).join(", ")}`,
    );
  }
  const device = deviceValue as Device;
  if (REFUSED_DEVICES.includes(device)) {
    throw new SettingsError(
      "BROKK_LINE_DEVICE",
      "must not be a desktop type: it would log the owner's PC out",
    );
  }

  const recoverValue = optional(env, "BROKK_LINE_RECOVER") ?? "replay";
  if (!(RECOVER_MODES as readonly string[]).includes(recoverValue)) {
    throw new SettingsError(
      "BROKK_LINE_RECOVER",
      "must be replay, history or off",
    );
  }

  const modeValue = optional(env, "BROKK_LINE_MODE") ?? "checkin";
  if (!(LINE_MODES as readonly string[]).includes(modeValue)) {
    throw new SettingsError("BROKK_LINE_MODE", "must be checkin or live");
  }

  const maxBytesValue = optional(env, "BROKK_LINE_MEDIA_MAX_BYTES");
  const portValue = optional(env, "BROKK_PORT");

  return {
    databaseUrl,
    eventSourcePassword,
    apiToken,
    stateDir: optional(env, "BROKK_LINE_STATE_DIR") ?? "/state",
    mediaDir: optional(env, "BROKK_LINE_MEDIA_DIR") ?? "/media",
    device,
    appVersion: optional(env, "BROKK_LINE_APP_VERSION"),
    mediaMaxBytes: maxBytesValue
      ? positiveInt("BROKK_LINE_MEDIA_MAX_BYTES", maxBytesValue, 2 ** 31)
      : 26_214_400,
    recover: recoverValue as RecoverMode,
    mode: modeValue as LineMode,
    port: portValue ? positiveInt("BROKK_PORT", portValue, 65_535) : 8080,
    otlpEndpoint: optional(env, "OTEL_EXPORTER_OTLP_ENDPOINT"),
  };
}
