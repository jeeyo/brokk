// The integration interface: what every integration serves over HTTP and
// what brokk-core expects back.
import type { HeartbeatRow, NewEvent } from "@brokk/db/schema";

/** Every integration listens on this port. */
export const INTEGRATION_PORT = 8080;

/** The interface version an integration declares. */
export const INTERFACE_VERSION = 1;

/** Client timeouts. A call past them fails with `unavailable`. */
export const READ_TIMEOUT_MS = 10_000;
export const PURGE_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Capability declaration (GET /v1/capabilities)

export const CAPABILITIES = ["events", "read", "action"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const FIELD_TYPES = [
  "string",
  "integer",
  "boolean",
  /** ISO 8601 with an offset, for example 2026-11-17T08:00:00+07:00. */
  "timestamp",
  /** YYYY-MM-DD. */
  "date",
  "enum",
] as const;
export type FieldTypeName = (typeof FIELD_TYPES)[number];

/** The type of one input field of a read query or action. */
export interface FieldSpec {
  type: FieldTypeName;
  required: boolean;
  /** For `enum` only: the allowed values. */
  values?: readonly string[];
  /** For `integer`: the largest value. For `string`: the longest length. */
  max?: number;
}

export type FieldSpecs = Readonly<Record<string, FieldSpec>>;

export const OUTPUT_KINDS = ["json", "binary"] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];

/** Names of read queries and actions. */
export const OPERATION_NAME_PATTERN = /^[a-z_]+$/;

/** A read query or an action. */
export interface OperationDescription {
  /** Matches OPERATION_NAME_PATTERN. */
  name: string;
  input: FieldSpecs;
  output: OutputKind;
}
/**
 * Phase 13, for a read whose result is a list: each entry is judged by a
 * watch on its own. `list` is the result's field holding the entries; `key`
 * the entry's fields that together name it. Without it, a watch judges the
 * whole result as one reading.
 */
export interface ReadWatchList {
  list: string;
  key: readonly string[];
}

export interface ReadDescription extends OperationDescription {
  /** Phase 13: how a watch takes this read's result; `false`: not for watches. */
  watch?: ReadWatchList | false;
}
export type ActionDescription = OperationDescription;

/**
 * "qr": the service shows a QR code (LINE). "password": the owner types a
 * user name and a password or API key in the web UI; the service checks
 * them with the outside service and keeps them on its own volume. The
 * address is set by the deployment.
 */
export const LOGIN_KINDS = ["none", "qr", "password"] as const;
export type LoginKind = (typeof LOGIN_KINDS)[number];

/** A daily window in the platform's time zone; `from` after `to` runs past midnight. */
export interface WatchHours {
  /** "HH:MM". */
  from: string;
  /** "HH:MM". */
  to: string;
}

/**
 * Phase 13: hints for watches (watch.ts). Every one is optional, and an
 * integration without any can still be watched: its events one by one, and
 * each of its JSON reads as a reading.
 */
export interface WatchHints {
  /**
   * A JSON read without input that fetches what arrived outside and stores
   * it as events, asked for before a watch looks at the events. For an
   * integration that does not keep itself up to date.
   */
  refresh?: string;
  /** How long `refresh` may take. Default READ_TIMEOUT_MS. */
  refreshTimeoutMs?: number;
  /** The fewest minutes between two checks. Default 1. */
  minMinutes?: number;
  /** When a new watch checks, unless the owner says otherwise. Default: all day. */
  hours?: WatchHours;
}

export interface CapabilityDeclaration {
  integration: string;
  /** Shown to the owner: the integration's name ("FreshRSS"). */
  title: string;
  /** Shown to the owner: one sentence on what it gives bots. */
  description: string;
  interfaceVersion: number;
  capabilities: readonly Capability[];
  /** Only the reads the integration answers itself. */
  reads: readonly ReadDescription[];
  actions: readonly ActionDescription[];
  /** True when the integration keeps files and serves POST /v1/purge. */
  purge: boolean;
  login: LoginKind;
  /** Phase 13: hints for watches. Not part of the declaration check. */
  watch?: WatchHints;
}

// ---------------------------------------------------------------------------
// Health (GET /v1/health)

export const HEALTH_STATES = [
  "listening",
  "connecting",
  "needs_login",
  "logging_in",
  "stopped",
] as const;
export type HealthState = (typeof HEALTH_STATES)[number];

export interface IntegrationHealth {
  state: HealthState;
  /** ISO 8601. The last ping or operation from the outside service. */
  lastExchangeAt: string | null;
  /** Write calls refused by the guard since start. Expected 0. */
  blockedWrites: number;
  /** ISO 8601. Process start. */
  startedAt: string;
}

// ---------------------------------------------------------------------------
// Login (POST/GET /v1/{integration}/login, POST /v1/{integration}/login/cancel)

export const LOGIN_STATES = [
  "idle",
  "starting",
  "qr",
  "pin",
  "logged_in",
  "failed",
] as const;
export type LoginStateName = (typeof LOGIN_STATES)[number];

export const LOGIN_ERRORS = [
  "qr_expired",
  "cancelled",
  "refused",
  "network",
  "internal",
] as const;
export type LoginErrorCode = (typeof LOGIN_ERRORS)[number];

/** Never logged and never put on a span: qrUrl and pin are secrets. */
export interface LoginStatus {
  state: LoginStateName;
  /** Only in `qr`. */
  qrUrl?: string;
  /** Only in `pin`. */
  pin?: string;
  /** ISO 8601. */
  startedAt: string;
  /** Only in `failed`. */
  error?: LoginErrorCode;
  /** Only for `login: "password"` in `logged_in`: the user name (not secret). */
  user?: string;
}

export interface LoginStartRequest {
  /** Default false. True deletes the old token and storage first. */
  replace?: boolean;
  /** Only for `login: "password"`. Never logged and never put on a span. */
  user?: string;
  /** Only for `login: "password"`: a password or API key. Never logged. */
  password?: string;
}

/** What a `login: "password"` integration is given. Never logged. */
export interface LoginCredentials {
  user: string;
  password: string;
}

/** The longest user name or password the login route takes. */
export const CREDENTIAL_MAX = 512;

// ---------------------------------------------------------------------------
// Reads, actions, purge

/** Values after the input check: strings (also timestamps, dates, enums), integers, booleans. */
export type InputValue = string | number | boolean;
export type Input = Readonly<Record<string, InputValue>>;

/** POST /v1/reads/{name} */
export interface ReadRequest {
  input: Record<string, unknown>;
}

/** The body for `output: "json"`. Binary output is the bytes themselves. */
export interface ReadJsonResponse<T = unknown> {
  result: T;
}

/** POST /v1/actions/{name} */
export interface ActionRequest {
  /** uuid; the repeat key. */
  proposalId: string;
  fields: Record<string, unknown>;
}

export const ACTION_OUTCOMES = ["done", "already_applied"] as const;
export type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

export interface ActionResponse<T = Record<string, unknown>> {
  outcome: ActionOutcome;
  item: T;
}

/** POST /v1/purge */
export interface PurgeRequest {
  /** YYYY-MM-DD. Delete what was stored on days (UTC) before this date. */
  before: string;
}

export interface PurgeResponse {
  deletedFiles: number;
  deletedDays: number;
}

// ---------------------------------------------------------------------------
// Errors

/** Every error code, with its HTTP status. */
export const ERROR_STATUS = {
  bad_input: 400,
  unauthorized: 401,
  unknown_read: 404,
  unknown_action: 404,
  media_missing: 404,
  /** A path or method the server does not serve. Not in the addendum's table. */
  not_found: 404,
  already_logged_in: 409,
  login_in_progress: 409,
  changed_since: 409,
  not_logged_in: 503,
  /** The outside service did not answer in time or could not be reached (Phase 5). */
  upstream_unavailable: 503,
  /** An action may or may not have happened, and must not be tried again. */
  unconfirmed: 502,
  /** The service refused an action, which was not done; trying again now will not help. */
  refused: 422,
  /** The chat takes no encrypted message, and `allowPlain` was not given. Nothing was sent. */
  plain_only: 422,
  internal: 500,
} as const;
export type ErrorCode = keyof typeof ERROR_STATUS;
export const ERROR_CODES = Object.keys(ERROR_STATUS) as ErrorCode[];

/** Every error body. Never free text, a message body, a file path or a URL. */
export interface ErrorBody {
  error: ErrorCode;
  /** The input field that failed its check. */
  field?: string;
}

/** What the client reports: an error code, or `unavailable` for a network failure or timeout. */
export type ClientErrorCode = ErrorCode | "unavailable";

// ---------------------------------------------------------------------------
// Event shape and heartbeat row

/**
 * One event as an event source writes it, through `insertEvent` from
 * `@brokk/db` with the `brokk_event_source` account. `seq` and `storedAt`
 * are the database's.
 */
export type IntegrationEvent = Omit<NewEvent, "seq" | "storedAt">;

/** One connection-log row. An event source writes one per minute of successful exchange. */
export type { HeartbeatRow };
