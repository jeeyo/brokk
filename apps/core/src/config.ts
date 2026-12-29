// Reads brokk-core's settings from the environment.
//
// Each part of brokk declares the settings it needs. The parts in `always`
// are always on. Every other part is switched on by naming it in
// BROKK_FEATURES; only then are its settings required. A part that is on and
// missing a setting stops the process at start with a message naming it.

import {
  InstanceFileError,
  readInstancesFile,
  type PrometheusInstance,
} from "@brokk/integration-api";

export type Env = Readonly<Record<string, string | undefined>>;

export interface SettingSpec {
  name: string;
  required: boolean;
  /** Checks the value; returns a message when it is not acceptable. */
  check?: (value: string) => string | undefined;
}

export interface PartSpec {
  name: string;
  settings: readonly SettingSpec[];
}

export const featureNames = [
  "line",
  "caldav",
  "freshrss",
  "prometheus",
  "push",
  "sandbox",
  "runs",
  "watches",
] as const;
export type Feature = (typeof featureNames)[number];

function isUrl(value: string): string | undefined {
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:")
      return "must be an http(s) address";
    return undefined;
  } catch {
    return "must be an address";
  }
}

function isPostgresUrl(value: string): string | undefined {
  try {
    const u = new URL(value);
    if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") {
      return "must be a postgres:// address";
    }
    return undefined;
  } catch {
    return "must be a postgres:// address";
  }
}

function isSessionKey(value: string): string | undefined {
  if (!/^[0-9a-fA-F]+$/.test(value) || value.length % 2 !== 0)
    return "must be hex";
  if (value.length < 64) return "must be at least 32 bytes (64 hex characters)";
  return undefined;
}

function isApiToken(value: string): string | undefined {
  if (!/^[0-9a-fA-F]+$/.test(value) || value.length % 2 !== 0)
    return "must be hex";
  if (value.length < 64) return "must be at least 32 bytes (64 hex characters)";
  return undefined;
}

function isPositiveInt(value: string): string | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0
    ? undefined
    : "must be a positive whole number";
}

function isWholeNumber(value: string): string | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? undefined : "must be a whole number";
}

function isSimilarity(value: string): string | undefined {
  const n = Number(value);
  return value.trim() !== "" && Number.isFinite(n) && n >= 0.1 && n <= 1
    ? undefined
    : "must be a number from 0.1 to 1";
}

function isTimeZone(value: string): string | undefined {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return undefined;
  } catch {
    return "must be an IANA time zone such as Asia/Bangkok";
  }
}

function isBase64Url(value: string): string | undefined {
  return /^[A-Za-z0-9_-]+$/.test(value)
    ? undefined
    : "must be URL-safe base64 (as web-push generate-vapid-keys makes it)";
}

function isVapidSubject(value: string): string | undefined {
  if (value.startsWith("mailto:")) return undefined;
  try {
    return new URL(value).protocol === "https:"
      ? undefined
      : "must be an https: address or a mailto: address";
  } catch {
    return "must be an https: address or a mailto: address";
  }
}

function isPort(value: string): string | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 65536
    ? undefined
    : "must be a port number";
}

function isBackend(value: string): string | undefined {
  return value === "opensandbox" || value === "fake" || value === "pod"
    ? undefined
    : "must be opensandbox, pod or fake";
}

function isDnsLabel(value: string): string | undefined {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(value)
    ? undefined
    : "must be a lower-case DNS label";
}

function isDomain(value: string): string | undefined {
  return value.length <= 253 &&
    /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      value,
    )
    ? undefined
    : "must be a lower-case domain name";
}

function isQuantity(value: string): string | undefined {
  return /^[0-9]+(\.[0-9]+)?(m|Ki|Mi|Gi|Ti)?$/.test(value)
    ? undefined
    : "must be a Kubernetes quantity such as 1, 500m or 8Gi";
}

function isClockTime(value: string): string | undefined {
  return /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value)
    ? undefined
    : "must be a time of day as HH:MM";
}

function isTraceTemplate(value: string): string | undefined {
  if (!value.includes("{traceId}")) return "must contain {traceId}";
  return isUrl(value.replaceAll("{traceId}", "x"));
}

function isSearchUrl(value: string): string | undefined {
  if (!value.includes("{q}")) return "must contain {q}";
  return isUrl(value.replace("{q}", "x"));
}

export const loginKinds = ["oidc", "password"] as const;
export type LoginKind = (typeof loginKinds)[number];

/**
 * How the owner logs in (BROKK_LOGIN, default `oidc`). `oidc`: the login
 * service (Pocket-ID). `password`: a username and a password whose scrypt
 * hash is set (auth/password.ts makes one).
 */
export const loginParts: Readonly<Record<LoginKind, PartSpec>> = {
  oidc: {
    name: "login",
    settings: [
      { name: "BROKK_OIDC_ISSUER", required: true, check: isUrl },
      { name: "BROKK_OIDC_CLIENT_ID", required: true },
      { name: "BROKK_OIDC_CLIENT_SECRET", required: true },
      { name: "BROKK_OWNER_SUBJECT", required: true },
    ],
  },
  password: {
    name: "login (password)",
    settings: [
      { name: "BROKK_OWNER_USERNAME", required: true, check: isUsername },
      {
        name: "BROKK_OWNER_PASSWORD_HASH",
        required: true,
        check: isPasswordHash,
      },
    ],
  },
};

function isUsername(value: string): string | undefined {
  return /^[A-Za-z0-9._-]{1,64}$/.test(value)
    ? undefined
    : "must be 1 to 64 letters, digits, dots, dashes or underscores";
}

function isPasswordHash(value: string): string | undefined {
  return /^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/.test(value)
    ? undefined
    : "must be a hash made by auth/password.ts (scrypt$N$r$p$salt$hash)";
}

/** Parts that are always on. */
export const alwaysParts: readonly PartSpec[] = [
  {
    name: "database",
    settings: [
      { name: "BROKK_DATABASE_URL", required: true, check: isPostgresUrl },
    ],
  },
  {
    name: "web",
    settings: [
      { name: "BROKK_PUBLIC_URL", required: true, check: isUrl },
      { name: "BROKK_SESSION_KEY", required: true, check: isSessionKey },
      { name: "BROKK_PORT", required: false, check: isPort },
      { name: "BROKK_TIME_ZONE", required: false, check: isTimeZone },
    ],
  },
  {
    name: "telemetry",
    settings: [
      { name: "OTEL_EXPORTER_OTLP_ENDPOINT", required: false, check: isUrl },
      // Phase 8 addendum, "Settings": the run page's trace and log links.
      {
        name: "BROKK_TRACE_URL_TEMPLATE",
        required: false,
        check: isTraceTemplate,
      },
      {
        name: "BROKK_LOGS_URL_TEMPLATE",
        required: false,
        check: isTraceTemplate,
      },
    ],
  },
  // Browser tests only (Phase 8): "on" makes
  // the clock an offset clock and adds POST /api/test/clock. No deployment
  // sets it.
  {
    name: "test",
    settings: [
      {
        name: "BROKK_TEST_CLOCK",
        required: false,
        check: (v) =>
          v === "on" || v === "off" ? undefined : "must be on or off",
      },
      // LINE triggers: off unless brokk-line is always connected
      // (BROKK_LINE_MODE=live); the browser tests turn them on.
      {
        name: "BROKK_LINE_TRIGGERS",
        required: false,
        check: (v) =>
          v === "on" || v === "off" ? undefined : "must be on or off",
      },
    ],
  },
  // Phase 8 addendum, "The retention job" and "Settings". Always on.
  {
    name: "retention",
    settings: [
      { name: "BROKK_RETENTION_DAYS", required: false, check: isPositiveInt },
      { name: "BROKK_RETENTION_TIME", required: false, check: isClockTime },
      { name: "BROKK_RETENTION_BATCH", required: false, check: isPositiveInt },
    ],
  },
];

/** The retention settings (Phase 8 addendum, "Settings"). */
export interface RetentionConfig {
  days: number;
  /** Earliest platform time of day for the daily pass, HH:MM. */
  time: string;
  batch: number;
}

export const RETENTION_DEFAULTS: RetentionConfig = {
  days: 365,
  time: "03:30",
  batch: 5000,
};

/**
 * Parts switched on by BROKK_FEATURES. LINE's settings are fixed by the
 * Phase 2 addendum ("brokk-core settings added"); the others are
 * placeholders until their phase's addendum fixes them.
 */
export const featureParts: Readonly<Record<Feature, PartSpec>> = {
  line: {
    name: "line",
    settings: [
      { name: "BROKK_LINE_URL", required: true, check: isUrl },
      { name: "BROKK_LINE_API_TOKEN", required: true, check: isApiToken },
    ],
  },
  // Phase 10 addendum: FreshRSS, an event source like LINE.
  freshrss: {
    name: "freshrss",
    settings: [
      { name: "BROKK_FRESHRSS_URL", required: true, check: isUrl },
      { name: "BROKK_FRESHRSS_API_TOKEN", required: true, check: isApiToken },
    ],
  },
  // Phase 12 addendum: Prometheus instances, served by brokk-prometheus.
  // The instance file is read and checked in loadConfig.
  prometheus: {
    name: "prometheus",
    settings: [
      { name: "BROKK_PROMETHEUS_URL", required: true, check: isUrl },
      { name: "BROKK_PROMETHEUS_API_TOKEN", required: true, check: isApiToken },
      { name: "BROKK_PROMETHEUS_INSTANCES_FILE", required: true },
    ],
  },
  // Phase 5 addendum, "Settings".
  caldav: {
    name: "caldav",
    settings: [
      { name: "BROKK_CALDAV_URL", required: true, check: isUrl },
      { name: "BROKK_CALDAV_API_TOKEN", required: true, check: isApiToken },
      ...(
        [
          "BROKK_PROPOSAL_ATTEMPTS",
          "BROKK_PROPOSAL_RETRY_SECONDS",
          "BROKK_PROPOSAL_POLL_MS",
          "BROKK_PROPOSAL_PAST_DAYS",
          "BROKK_PROPOSAL_FUTURE_DAYS",
          "BROKK_CALDAV_HEALTH_POLL_SECONDS",
        ] as const
      ).map((name) => ({ name, required: false, check: isPositiveInt })),
    ],
  },
  // Phase 6 addendum, "Settings".
  push: {
    name: "push",
    settings: [
      {
        name: "BROKK_PUSH_VAPID_PUBLIC_KEY",
        required: true,
        check: isBase64Url,
      },
      {
        name: "BROKK_PUSH_VAPID_PRIVATE_KEY",
        required: true,
        check: isBase64Url,
      },
      { name: "BROKK_PUSH_SUBJECT", required: false, check: isVapidSubject },
      {
        name: "BROKK_PUSH_DISCONNECT_MINUTES",
        required: false,
        check: isPositiveInt,
      },
      { name: "BROKK_PUSH_TIMEOUT_MS", required: false, check: isPositiveInt },
      // Tests only: deliver every push to this address instead (the push fake).
      {
        name: "BROKK_PUSH_TEST_TRANSPORT_URL",
        required: false,
        check: isUrl,
      },
    ],
  },
  // Phase 7 addendum, "Settings". The OpenSandbox address and key are
  // required for the opensandbox backend, the fake's address for the fake
  // (checked in loadConfig).
  sandbox: {
    name: "sandbox",
    settings: [
      { name: "BROKK_SANDBOX_BACKEND", required: false, check: isBackend },
      { name: "BROKK_OPENSANDBOX_URL", required: false, check: isUrl },
      { name: "BROKK_OPENSANDBOX_API_KEY", required: false },
      { name: "BROKK_SANDBOX_FAKE_URL", required: false, check: isUrl },
      { name: "BROKK_SANDBOX_IMAGE", required: true },
      { name: "BROKK_SANDBOX_NAMESPACE", required: false, check: isDnsLabel },
      { name: "BROKK_SANDBOX_CLAIMS_URL", required: false, check: isUrl },
      // The pod backend: brokk-core starts each sandbox as a pod itself.
      { name: "BROKK_SANDBOX_KUBE_URL", required: false, check: isUrl },
      { name: "BROKK_SANDBOX_RUNTIME_CLASS", required: false },
      { name: "BROKK_SANDBOX_NODE", required: false },
      {
        name: "BROKK_SANDBOX_STORAGE_CLASS",
        required: false,
        check: isDnsLabel,
      },
      { name: "BROKK_SANDBOX_VOLUME_SIZE", required: false, check: isQuantity },
      { name: "BROKK_SANDBOX_LABEL_PREFIX", required: false, check: isDomain },
      { name: "BROKK_SANDBOX_BROWSER_IMAGE", required: false },
      { name: "BROKK_SANDBOX_CPU", required: false, check: isQuantity },
      { name: "BROKK_SANDBOX_MEMORY", required: false, check: isQuantity },
      ...(
        [
          "BROKK_SANDBOX_MAX_RUNNING",
          "BROKK_SANDBOX_IDLE_MINUTES",
          "BROKK_SANDBOX_START_TIMEOUT_SECONDS",
          "BROKK_SANDBOX_TIMEOUT_SECONDS",
          "BROKK_SANDBOX_MAX_WAITS",
          "BROKK_SANDBOX_WAIT_MAX_MINUTES",
          "BROKK_SANDBOX_PAGE_MAX_CHARS",
          "BROKK_SANDBOX_NAV_TIMEOUT_SECONDS",
          "BROKK_SHELL_OUTPUT_MAX_CHARS",
        ] as const
      ).map((name) => ({ name, required: false, check: isPositiveInt })),
      { name: "BROKK_SANDBOX_SEARCH_URL", required: false, check: isSearchUrl },
      { name: "BROKK_TAVILY_API_KEY", required: false },
      { name: "BROKK_INTERNAL_DOMAIN", required: true, check: isDomain },
      {
        name: "BROKK_SANDBOX_INTERNAL_PROXY_URL",
        required: true,
        check: isUrl,
      },
    ],
  },
  // Phase 13: watches. Needs `runs`.
  watches: {
    name: "watches",
    settings: [
      { name: "BROKK_DECISION_URL", required: true, check: isUrl },
      ...(
        [
          "BROKK_DECISION_TIMEOUT_SECONDS",
          "BROKK_WATCH_ITEMS_PER_CHECK",
        ] as const
      ).map((name) => ({ name, required: false, check: isPositiveInt })),
    ],
  },
  // Phase 3 addendum, "Settings": the scheduler, run worker and tool server.
  runs: {
    name: "runs",
    settings: [
      { name: "BROKK_HARNESS_URL", required: true, check: isUrl },
      { name: "BROKK_HARNESS_PASSWORD", required: true },
      { name: "BROKK_HARNESS_WORKSPACE_URL", required: true, check: isUrl },
      {
        name: "BROKK_HARNESS_WORKSPACE_TOKEN",
        required: true,
        check: isApiToken,
      },
      { name: "BROKK_TOOL_SERVER_PORT", required: false, check: isPort },
      { name: "BROKK_TOOL_SERVER_URL", required: true, check: isUrl },
      ...(
        [
          "BROKK_RUN_DEADLINE_SECONDS",
          "BROKK_RUN_MESSAGE_LIMIT",
          "BROKK_RUN_TOOL_CALL_LIMIT",
          "BROKK_SESSION_MAX_CHARS",
          "BROKK_RUN_TOOL_RESULT_MAX_CHARS",
          "BROKK_CHECKPOINT_TURNS",
          "BROKK_CHECKPOINT_CHARS",
          "BROKK_CHECKPOINT_MAX_CHARS",
          "BROKK_CHECKPOINT_DEADLINE_SECONDS",
          "BROKK_TIMER_SKIP_MINUTES",
          "BROKK_REQUEST_EXPIRY_DAYS",
          "BROKK_PAUSE_AFTER_FAILURES",
        ] as const
      ).map((name) => ({ name, required: false, check: isPositiveInt })),
      {
        name: "BROKK_TRIGGER_COLLECT_SECONDS",
        required: false,
        check: isWholeNumber,
      },
      {
        name: "BROKK_TIMER_SPREAD_SECONDS",
        required: false,
        check: isWholeNumber,
      },
      {
        name: "BROKK_LATE_ARRIVAL_MINUTES",
        required: false,
        check: isWholeNumber,
      },
      { name: "BROKK_BOT_DEFAULTS_DIR", required: false },
      // Phase 4 addendum, "Settings".
      ...(
        [
          "BROKK_MEMORY_PAGE_MAX_CHARS",
          "BROKK_MEMORY_PAGES_PER_BOT",
          "BROKK_MEMORY_SHARED_PAGES",
          "BROKK_MEMORY_INDEX_MAX_ENTRIES",
          "BROKK_MEMORY_INDEX_MAX_CHARS",
        ] as const
      ).map((name) => ({ name, required: false, check: isPositiveInt })),
      {
        name: "BROKK_MEMORY_SEARCH_MIN_SIMILARITY",
        required: false,
        check: isSimilarity,
      },
      // Phase 6 addendum, "Settings".
      ...(
        ["BROKK_VIEW_IMAGE_MAX_BYTES", "BROKK_VIEW_IMAGE_PER_RUN"] as const
      ).map((name) => ({ name, required: false, check: isPositiveInt })),
    ],
  },
};

/** Phase 13: brokk-decision, and how much one check asks it. */
export interface WatchesConfig {
  url: string;
  timeoutMs: number;
  itemsPerCheck: number;
}

export const WATCHES_DEFAULTS = {
  timeoutSeconds: 120,
  itemsPerCheck: 50,
} as const;

/** The watch settings, or undefined when `watches` or `runs` is off. */
export function watchesConfig(
  config: Pick<Config, "features" | "featureSettings">,
): WatchesConfig | undefined {
  if (!config.features.has("watches") || !config.features.has("runs"))
    return undefined;
  const s = config.featureSettings;
  const num = (name: string, fallback: number) =>
    s[name] === undefined ? fallback : Number(s[name]);
  const d = WATCHES_DEFAULTS;
  return {
    url: s["BROKK_DECISION_URL"] ?? "",
    timeoutMs: num("BROKK_DECISION_TIMEOUT_SECONDS", d.timeoutSeconds) * 1000,
    itemsPerCheck: num("BROKK_WATCH_ITEMS_PER_CHECK", d.itemsPerCheck),
  };
}

/** The run settings with their defaults (addendum, "Settings"). */
export interface RunsConfig {
  harnessUrl: string;
  harnessPassword: string;
  workspaceUrl: string;
  workspaceToken: string;
  toolServerPort: number;
  toolServerUrl: string;
  deadlineSeconds: number;
  messageLimit: number;
  toolCallLimit: number;
  sessionMaxChars: number;
  toolResultMaxChars: number;
  checkpointTurns: number;
  checkpointChars: number;
  checkpointMaxChars: number;
  checkpointDeadlineSeconds: number;
  timerSkipMinutes: number;
  /** Timers start up to this long after their set time, so that those set to the same time do not start together. 0: exactly on time. */
  timerSpreadSeconds: number;
  triggerCollectSeconds: number;
  lateArrivalMinutes: number;
  requestExpiryDays: number;
  pauseAfterFailures: number;
  botDefaultsDir: string;
  timeZone: string;
  /** Phase 9: what the owner is called (Config.ownerName). */
  ownerName?: string | undefined;
  // Phase 4: memory.
  memoryPageMaxChars: number;
  memoryPagesPerBot: number;
  memorySharedPages: number;
  memoryIndexMaxEntries: number;
  memoryIndexMaxChars: number;
  memorySearchMinSimilarity: number;
  // Phase 6: images.
  viewImageMaxBytes: number;
  viewImagePerRun: number;
}

/** Phase 9: an owner name fit for a prompt: one line, no quotes, at most 60 characters. */
export function ownerNameFrom(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const name = v
    .replace(/["\\\s]+/g, " ")
    .trim()
    .slice(0, 60);
  return name === "" ? undefined : name;
}

export const RUNS_DEFAULTS = {
  toolServerPort: 8081,
  // Includes the time the model server makes a request wait its turn.
  deadlineSeconds: 1800,
  messageLimit: 300,
  toolCallLimit: 60,
  sessionMaxChars: 200_000,
  toolResultMaxChars: 60_000,
  checkpointTurns: 40,
  checkpointChars: 60_000,
  checkpointMaxChars: 8_000,
  checkpointDeadlineSeconds: 900,
  timerSkipMinutes: 30,
  timerSpreadSeconds: 120,
  triggerCollectSeconds: 300,
  lateArrivalMinutes: 10,
  requestExpiryDays: 7,
  pauseAfterFailures: 3,
  botDefaultsDir: "/app/bots",
  memoryPageMaxChars: 20_000,
  memoryPagesPerBot: 2_000,
  memorySharedPages: 500,
  memoryIndexMaxEntries: 150,
  memoryIndexMaxChars: 6_000,
  memorySearchMinSimilarity: 0.6,
  viewImageMaxBytes: 5_242_880,
  viewImagePerRun: 8,
} as const;

/** The run settings, or undefined when `runs` is off. */
export function runsConfig(
  config: Pick<Config, "features" | "featureSettings" | "timeZone"> &
    Partial<Pick<Config, "ownerName">>,
): RunsConfig | undefined {
  if (!config.features.has("runs")) return undefined;
  const s = config.featureSettings;
  const num = (name: string, fallback: number) =>
    s[name] === undefined ? fallback : Number(s[name]);
  const d = RUNS_DEFAULTS;
  return {
    harnessUrl: s["BROKK_HARNESS_URL"] ?? "",
    harnessPassword: s["BROKK_HARNESS_PASSWORD"] ?? "",
    workspaceUrl: s["BROKK_HARNESS_WORKSPACE_URL"] ?? "",
    workspaceToken: s["BROKK_HARNESS_WORKSPACE_TOKEN"] ?? "",
    toolServerPort: num("BROKK_TOOL_SERVER_PORT", d.toolServerPort),
    toolServerUrl: s["BROKK_TOOL_SERVER_URL"] ?? "",
    deadlineSeconds: num("BROKK_RUN_DEADLINE_SECONDS", d.deadlineSeconds),
    messageLimit: num("BROKK_RUN_MESSAGE_LIMIT", d.messageLimit),
    toolCallLimit: num("BROKK_RUN_TOOL_CALL_LIMIT", d.toolCallLimit),
    sessionMaxChars: num("BROKK_SESSION_MAX_CHARS", d.sessionMaxChars),
    toolResultMaxChars: num(
      "BROKK_RUN_TOOL_RESULT_MAX_CHARS",
      d.toolResultMaxChars,
    ),
    checkpointTurns: num("BROKK_CHECKPOINT_TURNS", d.checkpointTurns),
    checkpointChars: num("BROKK_CHECKPOINT_CHARS", d.checkpointChars),
    checkpointMaxChars: num("BROKK_CHECKPOINT_MAX_CHARS", d.checkpointMaxChars),
    checkpointDeadlineSeconds: num(
      "BROKK_CHECKPOINT_DEADLINE_SECONDS",
      d.checkpointDeadlineSeconds,
    ),
    timerSkipMinutes: num("BROKK_TIMER_SKIP_MINUTES", d.timerSkipMinutes),
    timerSpreadSeconds: num("BROKK_TIMER_SPREAD_SECONDS", d.timerSpreadSeconds),
    triggerCollectSeconds: num(
      "BROKK_TRIGGER_COLLECT_SECONDS",
      d.triggerCollectSeconds,
    ),
    lateArrivalMinutes: num("BROKK_LATE_ARRIVAL_MINUTES", d.lateArrivalMinutes),
    requestExpiryDays: num("BROKK_REQUEST_EXPIRY_DAYS", d.requestExpiryDays),
    pauseAfterFailures: num("BROKK_PAUSE_AFTER_FAILURES", d.pauseAfterFailures),
    botDefaultsDir: s["BROKK_BOT_DEFAULTS_DIR"] ?? d.botDefaultsDir,
    timeZone: config.timeZone,
    ownerName: config.ownerName,
    memoryPageMaxChars: num(
      "BROKK_MEMORY_PAGE_MAX_CHARS",
      d.memoryPageMaxChars,
    ),
    memoryPagesPerBot: num("BROKK_MEMORY_PAGES_PER_BOT", d.memoryPagesPerBot),
    memorySharedPages: num("BROKK_MEMORY_SHARED_PAGES", d.memorySharedPages),
    memoryIndexMaxEntries: num(
      "BROKK_MEMORY_INDEX_MAX_ENTRIES",
      d.memoryIndexMaxEntries,
    ),
    memoryIndexMaxChars: num(
      "BROKK_MEMORY_INDEX_MAX_CHARS",
      d.memoryIndexMaxChars,
    ),
    memorySearchMinSimilarity: num(
      "BROKK_MEMORY_SEARCH_MIN_SIMILARITY",
      d.memorySearchMinSimilarity,
    ),
    viewImageMaxBytes: num("BROKK_VIEW_IMAGE_MAX_BYTES", d.viewImageMaxBytes),
    viewImagePerRun: num("BROKK_VIEW_IMAGE_PER_RUN", d.viewImagePerRun),
  };
}

/** The sandbox settings (Phase 7 addendum, "Settings"), with their defaults. */
export interface SandboxConfig {
  /**
   * "pod": a pod per sandbox, started by brokk-core: browser-only (the
   * Lightpanda sidecar when `browserImage` is set; no shell_run, no screen).
   * "opensandbox": the desktop through OpenSandbox.
   */
  backend: "opensandbox" | "pod" | "fake";
  /** Pod backend: the Kubernetes address override (tests), runtime class and node. */
  kubeUrl: string | undefined;
  runtimeClass: string;
  node: string;
  opensandboxUrl: string | undefined;
  opensandboxApiKey: string | undefined;
  fakeUrl: string | undefined;
  image: string;
  /**
   * Pod backend: BROKK_SANDBOX_BROWSER_IMAGE, the Lightpanda image run as a
   * sidecar beside the helper (pinned by digest). "": no browser, so no web_search or
   * web_fetch.
   */
  browserImage: string;
  namespace: string;
  /** Undefined: the in-cluster Kubernetes address and service account. */
  claimsUrl: string | undefined;
  storageClass: string;
  volumeSize: string;
  labelPrefix: string;
  cpu: string;
  memory: string;
  maxRunning: number;
  idleMinutes: number;
  startTimeoutSeconds: number;
  timeoutSeconds: number;
  maxWaits: number;
  waitMaxMinutes: number;
  searchUrl: string;
  /** Set: web_search asks Tavily, and searchUrl is not used. */
  tavilyApiKey: string | undefined;
  pageMaxChars: number;
  navTimeoutSeconds: number;
  shellOutputMaxChars: number;
  internalDomain: string;
  internalProxyUrl: string;
}

export const SANDBOX_DEFAULTS = {
  backend: "opensandbox",
  runtimeClass: "kata",
  namespace: "brokk-sandboxes",
  storageClass: "brokk-sandbox",
  volumeSize: "2Gi",
  labelPrefix: "brokk.example.test",
  cpu: "1",
  memory: "2Gi",
  maxRunning: 2,
  idleMinutes: 10,
  startTimeoutSeconds: 300,
  timeoutSeconds: 43_200,
  maxWaits: 3,
  waitMaxMinutes: 60,
  searchUrl: "https://html.duckduckgo.com/html/?q={q}",
  pageMaxChars: 40_000,
  navTimeoutSeconds: 30,
  shellOutputMaxChars: 20_000,
} as const;

/** The sandbox settings, or undefined when `sandbox` is off. */
export function sandboxConfig(
  config: Pick<Config, "features" | "featureSettings">,
): SandboxConfig | undefined {
  if (!config.features.has("sandbox")) return undefined;
  const s = config.featureSettings;
  const num = (name: string, fallback: number) =>
    s[name] === undefined ? fallback : Number(s[name]);
  const d = SANDBOX_DEFAULTS;
  return {
    backend: (s["BROKK_SANDBOX_BACKEND"] ?? d.backend) as
      "opensandbox" | "pod" | "fake",
    kubeUrl: s["BROKK_SANDBOX_KUBE_URL"],
    runtimeClass: s["BROKK_SANDBOX_RUNTIME_CLASS"] ?? d.runtimeClass,
    node: s["BROKK_SANDBOX_NODE"] ?? "",
    opensandboxUrl: s["BROKK_OPENSANDBOX_URL"],
    opensandboxApiKey: s["BROKK_OPENSANDBOX_API_KEY"],
    fakeUrl: s["BROKK_SANDBOX_FAKE_URL"],
    image: s["BROKK_SANDBOX_IMAGE"] ?? "",
    browserImage: s["BROKK_SANDBOX_BROWSER_IMAGE"] ?? "",
    namespace: s["BROKK_SANDBOX_NAMESPACE"] ?? d.namespace,
    claimsUrl: s["BROKK_SANDBOX_CLAIMS_URL"],
    storageClass: s["BROKK_SANDBOX_STORAGE_CLASS"] ?? d.storageClass,
    volumeSize: s["BROKK_SANDBOX_VOLUME_SIZE"] ?? d.volumeSize,
    labelPrefix: s["BROKK_SANDBOX_LABEL_PREFIX"] ?? d.labelPrefix,
    cpu: s["BROKK_SANDBOX_CPU"] ?? d.cpu,
    memory: s["BROKK_SANDBOX_MEMORY"] ?? d.memory,
    maxRunning: num("BROKK_SANDBOX_MAX_RUNNING", d.maxRunning),
    idleMinutes: num("BROKK_SANDBOX_IDLE_MINUTES", d.idleMinutes),
    startTimeoutSeconds: num(
      "BROKK_SANDBOX_START_TIMEOUT_SECONDS",
      d.startTimeoutSeconds,
    ),
    timeoutSeconds: num("BROKK_SANDBOX_TIMEOUT_SECONDS", d.timeoutSeconds),
    maxWaits: num("BROKK_SANDBOX_MAX_WAITS", d.maxWaits),
    waitMaxMinutes: num("BROKK_SANDBOX_WAIT_MAX_MINUTES", d.waitMaxMinutes),
    searchUrl: s["BROKK_SANDBOX_SEARCH_URL"] ?? d.searchUrl,
    tavilyApiKey: s["BROKK_TAVILY_API_KEY"],
    pageMaxChars: num("BROKK_SANDBOX_PAGE_MAX_CHARS", d.pageMaxChars),
    navTimeoutSeconds: num(
      "BROKK_SANDBOX_NAV_TIMEOUT_SECONDS",
      d.navTimeoutSeconds,
    ),
    shellOutputMaxChars: num(
      "BROKK_SHELL_OUTPUT_MAX_CHARS",
      d.shellOutputMaxChars,
    ),
    internalDomain: s["BROKK_INTERNAL_DOMAIN"] ?? "",
    internalProxyUrl: s["BROKK_SANDBOX_INTERNAL_PROXY_URL"] ?? "",
  };
}

/** The push settings (Phase 6 addendum, "Settings"), with their defaults. */
export interface PushConfig {
  publicKey: string;
  privateKey: string;
  /** VAPID subject: BROKK_PUSH_SUBJECT, else BROKK_PUBLIC_URL. */
  subject: string;
  disconnectMinutes: number;
  timeoutMs: number;
  /** Tests only: the address every push is delivered to instead. */
  testTransportUrl: string | undefined;
}

export const PUSH_DEFAULTS = {
  disconnectMinutes: 10,
  timeoutMs: 10_000,
} as const;

/** The push settings, or undefined when `push` is off. */
export function pushConfig(
  config: Pick<Config, "features" | "featureSettings" | "publicUrl">,
): PushConfig | undefined {
  if (!config.features.has("push")) return undefined;
  const s = config.featureSettings;
  const num = (name: string, fallback: number) =>
    s[name] === undefined ? fallback : Number(s[name]);
  return {
    publicKey: s["BROKK_PUSH_VAPID_PUBLIC_KEY"] ?? "",
    privateKey: s["BROKK_PUSH_VAPID_PRIVATE_KEY"] ?? "",
    subject: s["BROKK_PUSH_SUBJECT"] ?? config.publicUrl.origin,
    disconnectMinutes: num(
      "BROKK_PUSH_DISCONNECT_MINUTES",
      PUSH_DEFAULTS.disconnectMinutes,
    ),
    timeoutMs: num("BROKK_PUSH_TIMEOUT_MS", PUSH_DEFAULTS.timeoutMs),
    testTransportUrl: s["BROKK_PUSH_TEST_TRANSPORT_URL"],
  };
}

/** The calendar settings (Phase 5 addendum, "Settings"), with their defaults. */
export interface CaldavConfig {
  url: string;
  apiToken: string;
  proposalAttempts: number;
  proposalRetrySeconds: number;
  proposalPollMs: number;
  proposalPastDays: number;
  proposalFutureDays: number;
  healthPollSeconds: number;
}

export const CALDAV_DEFAULTS = {
  proposalAttempts: 3,
  proposalRetrySeconds: 10,
  proposalPollMs: 1_000,
  proposalPastDays: 30,
  proposalFutureDays: 1_830,
  healthPollSeconds: 30,
} as const;

/** The calendar settings, or undefined when `caldav` is off. */
export function caldavConfig(
  config: Pick<Config, "features" | "featureSettings">,
): CaldavConfig | undefined {
  if (!config.features.has("caldav")) return undefined;
  const s = config.featureSettings;
  const num = (name: string, fallback: number) =>
    s[name] === undefined ? fallback : Number(s[name]);
  const d = CALDAV_DEFAULTS;
  return {
    url: s["BROKK_CALDAV_URL"] ?? "",
    apiToken: s["BROKK_CALDAV_API_TOKEN"] ?? "",
    proposalAttempts: num("BROKK_PROPOSAL_ATTEMPTS", d.proposalAttempts),
    proposalRetrySeconds: num(
      "BROKK_PROPOSAL_RETRY_SECONDS",
      d.proposalRetrySeconds,
    ),
    proposalPollMs: num("BROKK_PROPOSAL_POLL_MS", d.proposalPollMs),
    proposalPastDays: num("BROKK_PROPOSAL_PAST_DAYS", d.proposalPastDays),
    proposalFutureDays: num("BROKK_PROPOSAL_FUTURE_DAYS", d.proposalFutureDays),
    healthPollSeconds: num(
      "BROKK_CALDAV_HEALTH_POLL_SECONDS",
      d.healthPollSeconds,
    ),
  };
}

export interface Config {
  databaseUrl: string;
  publicUrl: URL;
  /** The origin of BROKK_PUBLIC_URL, compared with each request's Origin. */
  publicOrigin: string;
  sessionKey: Buffer;
  login: LoginKind;
  /** Set when `login` is `oidc`. */
  oidc:
    | {
        issuer: URL;
        clientId: string;
        clientSecret: string;
      }
    | undefined;
  /** Set when `login` is `password`. */
  password: { username: string; hash: string } | undefined;
  /** The one account allowed in: the OIDC subject, or `password:<username>`. */
  ownerSubject: string;
  /**
   * Phase 9: what the owner is called, told to every run so a bot knows the
   * owner when chats name them: BROKK_OWNER_NAME, else the password login's
   * username. Undefined: not told.
   */
  ownerName: string | undefined;
  timeZone: string;
  port: number;
  features: ReadonlySet<Feature>;
  otlpEndpoint: string | undefined;
  /** Phase 8: the run page's links; `{traceId}` is replaced. Undefined: no link. */
  traceUrlTemplate: string | undefined;
  logsUrlTemplate: string | undefined;
  /** Browser tests only: BROKK_TEST_CLOCK=on. */
  testClock: boolean;
  /** BROKK_LINE_TRIGGERS=on: triggers on LINE (an always-connected brokk-line). */
  lineTriggers: boolean;
  /** Phase 8: the retention job. */
  retention: RetentionConfig;
  /** Settings of the switched-on feature parts, by name. */
  featureSettings: Readonly<Record<string, string>>;
  /** Phase 12: the instances in BROKK_PROMETHEUS_INSTANCES_FILE, with `prometheus` on. */
  prometheusInstances?: readonly PrometheusInstance[];
}

export class ConfigError extends Error {
  readonly setting: string | undefined;
  constructor(message: string, setting?: string) {
    super(message);
    this.name = "ConfigError";
    this.setting = setting;
  }
}

function value(env: Env, name: string): string | undefined {
  const v = env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

function checkPart(env: Env, part: PartSpec): void {
  for (const s of part.settings) {
    const v = value(env, s.name);
    if (v === undefined) {
      if (s.required) {
        throw new ConfigError(
          `${s.name} is not set; the ${part.name} part needs it`,
          s.name,
        );
      }
      continue;
    }
    const problem = s.check?.(v);
    if (problem) throw new ConfigError(`${s.name} ${problem}`, s.name);
  }
}

export function parseFeatures(raw: string | undefined): Set<Feature> {
  const out = new Set<Feature>();
  for (const item of (raw ?? "").split(",")) {
    const name = item.trim();
    if (!name) continue;
    if (!(featureNames as readonly string[]).includes(name)) {
      throw new ConfigError(
        `BROKK_FEATURES names an unknown part "${name}"; known parts: ${featureNames.join(", ")}`,
        "BROKK_FEATURES",
      );
    }
    out.add(name as Feature);
  }
  return out;
}

/** Reads and checks every setting. Throws ConfigError naming the first problem. */
export function loadConfig(env: Env = process.env): Config {
  const features = parseFeatures(env["BROKK_FEATURES"]);
  for (const part of alwaysParts) checkPart(env, part);
  const login = (value(env, "BROKK_LOGIN") ?? "oidc") as LoginKind;
  if (!loginKinds.includes(login)) {
    throw new ConfigError(
      `BROKK_LOGIN must be one of ${loginKinds.join(", ")}`,
      "BROKK_LOGIN",
    );
  }
  checkPart(env, loginParts[login]);
  const featureSettings: Record<string, string> = {};
  for (const f of features) {
    const part = featureParts[f];
    checkPart(env, part);
    for (const s of part.settings) {
      const v = value(env, s.name);
      if (v !== undefined) featureSettings[s.name] = v;
    }
  }

  const get = (name: string): string => value(env, name) as string;
  const publicUrl = new URL(get("BROKK_PUBLIC_URL"));
  // Phase 6: the VAPID subject defaults to the public address, which the
  // VAPID scheme accepts only as https:.
  if (
    features.has("push") &&
    value(env, "BROKK_PUSH_SUBJECT") === undefined &&
    publicUrl.protocol !== "https:"
  ) {
    throw new ConfigError(
      "BROKK_PUSH_SUBJECT is not set and BROKK_PUBLIC_URL is not https:; the push part needs an https: or mailto: subject",
      "BROKK_PUSH_SUBJECT",
    );
  }

  // Phase 7: which sandbox settings are required depends on the backend.
  if (features.has("sandbox")) {
    const backend = value(env, "BROKK_SANDBOX_BACKEND") ?? "opensandbox";
    const needed =
      backend === "fake"
        ? ["BROKK_SANDBOX_FAKE_URL"]
        : backend === "pod"
          ? []
          : ["BROKK_OPENSANDBOX_URL", "BROKK_OPENSANDBOX_API_KEY"];
    for (const name of needed) {
      if (value(env, name) === undefined)
        throw new ConfigError(
          `${name} is not set; the sandbox part needs it with BROKK_SANDBOX_BACKEND=${backend}`,
          name,
        );
    }
  }

  // Phase 12: a wrong instance file stops the start, naming the problem.
  let prometheusInstances: PrometheusInstance[] | undefined;
  if (features.has("prometheus")) {
    try {
      prometheusInstances = readInstancesFile(
        get("BROKK_PROMETHEUS_INSTANCES_FILE"),
      );
    } catch (err) {
      if (err instanceof InstanceFileError)
        throw new ConfigError(
          `BROKK_PROMETHEUS_INSTANCES_FILE: ${err.message}`,
          "BROKK_PROMETHEUS_INSTANCES_FILE",
        );
      throw err;
    }
  }

  return {
    databaseUrl: get("BROKK_DATABASE_URL"),
    publicUrl,
    publicOrigin: publicUrl.origin,
    sessionKey: Buffer.from(get("BROKK_SESSION_KEY"), "hex"),
    login,
    oidc:
      login === "oidc"
        ? {
            issuer: new URL(get("BROKK_OIDC_ISSUER")),
            clientId: get("BROKK_OIDC_CLIENT_ID"),
            clientSecret: get("BROKK_OIDC_CLIENT_SECRET"),
          }
        : undefined,
    password:
      login === "password"
        ? {
            username: get("BROKK_OWNER_USERNAME"),
            hash: get("BROKK_OWNER_PASSWORD_HASH"),
          }
        : undefined,
    ownerSubject:
      login === "oidc"
        ? get("BROKK_OWNER_SUBJECT")
        : `password:${get("BROKK_OWNER_USERNAME")}`,
    ownerName: ownerNameFrom(
      value(env, "BROKK_OWNER_NAME") ??
        (login === "password" ? get("BROKK_OWNER_USERNAME") : undefined),
    ),
    timeZone: value(env, "BROKK_TIME_ZONE") ?? "Asia/Bangkok",
    port: Number(value(env, "BROKK_PORT") ?? 8080),
    features,
    otlpEndpoint: value(env, "OTEL_EXPORTER_OTLP_ENDPOINT"),
    testClock: value(env, "BROKK_TEST_CLOCK") === "on",
    lineTriggers: value(env, "BROKK_LINE_TRIGGERS") === "on",
    traceUrlTemplate: value(env, "BROKK_TRACE_URL_TEMPLATE"),
    logsUrlTemplate: value(env, "BROKK_LOGS_URL_TEMPLATE"),
    retention: {
      days: Number(
        value(env, "BROKK_RETENTION_DAYS") ?? RETENTION_DEFAULTS.days,
      ),
      time: value(env, "BROKK_RETENTION_TIME") ?? RETENTION_DEFAULTS.time,
      batch: Number(
        value(env, "BROKK_RETENTION_BATCH") ?? RETENTION_DEFAULTS.batch,
      ),
    },
    featureSettings,
    ...(prometheusInstances ? { prometheusInstances } : {}),
  };
}
