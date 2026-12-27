import { phase3Api, type Phase3Api } from "./phase3";
import { registryApi, type RegistryApi } from "./registry";

// Typed calls to brokk-core. Every call goes to the same origin the page was
// served from, so the session cookie is sent and the same-origin check on
// state-changing calls passes.

export interface Me {
  displayName: string;
  /** Phase 11: the admin also sees Users; every user has their own integrations. */
  role: "admin" | "user";
}

/** Phase 11: one row of the admin's Users page. */
export interface UserRow {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "user";
  status: "active" | "disabled";
  createdAt: string;
  bots: number;
  runsToday: number;
  /** Step 2: internal hostnames opened to them; null for the admin (any). */
  internalHosts: string[] | null;
}

/** Phase 11 step 3: a user's limits. */
export interface Limits {
  runsPerDay: number;
  attachmentMb: number;
}

export interface UsagePeriod {
  runs: number;
  tokens: number;
  sandboxMinutes: number;
}

/** A user's limits and use today and this month. */
export interface Usage {
  limits: Limits;
  today: UsagePeriod;
  month: UsagePeriod;
  attachmentMb: number;
}

/** An open invite (its link is shown once, when made). */
export interface InviteRow {
  id: string;
  expiresAt: string;
  createdAt: string;
}

export type Connection = "connected" | "disconnected" | "never_connected";

export type ServiceState =
  | "listening"
  | "connecting"
  | "needs_login"
  | "logging_in"
  | "stopped"
  | "unreachable";

export interface DisconnectedPeriod {
  from: string;
  to: string;
  ongoing: boolean;
}

/** One entry of GET /api/integrations. */
export interface IntegrationStatus {
  name: string;
  /** The integration's own title and one-line description. */
  title?: string;
  description?: string;
  capabilities: string[];
  connection: Connection;
  disconnectedSince: string | null;
  lastHeartbeatAt: string | null;
  service: ServiceState;
  periods: DisconnectedPeriod[];
  /** How the owner signs in: a QR code (LINE), a user name and password, or not at all. */
  login?: "none" | "qr" | "password";
  /** "skill": runs in a bot's sandbox; nothing to connect. */
  kind?: "service" | "skill";
  /** A bot may hold it only with the shell turned on. */
  requiresSandbox?: boolean;
}

/** Phase 13: how often watches check an integration (the admin's setting). */
export interface WatchTiming {
  integration: string;
  title: string;
  everyMinutes: number;
  /** null: all day and night. */
  hours: { from: string; to: string } | null;
}

export type LoginStateName =
  "idle" | "starting" | "qr" | "pin" | "logged_in" | "failed";

/** brokk-line's login state, passed on by brokk-core. Never stored. */
export interface LoginState {
  state: LoginStateName;
  qrUrl?: string;
  pin?: string;
  startedAt?: string;
  /** For a user name and password sign-in, in `logged_in`. */
  user?: string;
  error?: string;
}

/** brokk-core answered 401: there is no valid session. */
export class UnauthorizedError extends Error {
  constructor() {
    super("not signed in");
    this.name = "UnauthorizedError";
  }
}

export class ApiError extends Error {
  readonly status: number;
  /** The `error` code of the body, when there was one. */
  readonly code: string | undefined;
  /** The `field` of a `bad_input` body, when there was one. */
  readonly field: string | undefined;
  constructor(status: number, code?: string, field?: string) {
    super(`brokk-core answered ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClient extends Phase3Api, RegistryApi {
  me(): Promise<Me>;
  logout(): Promise<void>;
  users(): Promise<UserRow[]>;
  patchUser(
    id: string,
    patch: { status?: "active" | "disabled"; displayName?: string },
  ): Promise<UserRow>;
  deleteUser(id: string): Promise<void>;
  myUsage(): Promise<Usage>;
  usage(userId: string): Promise<Usage>;
  setLimits(userId: string, limits: Partial<Limits>): Promise<Limits>;
  limitDefaults(): Promise<Limits>;
  setLimitDefaults(limits: Partial<Limits>): Promise<Limits>;
  /** Step 2: the internal hostnames the user's bots may list (the whole list). */
  putInternalHosts(
    id: string,
    hostnames: string[],
  ): Promise<{ hostnames: string[] }>;
  invites(): Promise<InviteRow[]>;
  /** A new invite; `url` is shown this once. */
  createInvite(): Promise<{ id: string; url: string; expiresAt: string }>;
  revokeInvite(id: string): Promise<void>;
  integrations(): Promise<IntegrationStatus[]>;
  /** Admin only. */
  watchTiming(): Promise<WatchTiming[]>;
  setWatchTiming(
    integration: string,
    change: Partial<Pick<WatchTiming, "everyMinutes" | "hours">>,
  ): Promise<WatchTiming>;
  lineLoginStart(replace: boolean): Promise<LoginState>;
  lineLoginState(): Promise<LoginState>;
  lineLoginCancel(): Promise<LoginState>;
  /** A "password" sign-in. The password is sent once and never stored here. */
  signIn(
    integration: string,
    user: string,
    password: string,
    replace: boolean,
  ): Promise<LoginState>;
  signInState(integration: string): Promise<LoginState>;
  signOut(integration: string): Promise<LoginState>;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function asLoginState(body: unknown, status: number): LoginState {
  if (!isObject(body) || typeof body["state"] !== "string") {
    throw new ApiError(status);
  }
  return body as unknown as LoginState;
}

export function createApiClient(
  fetchFn: Fetch = (i, init) => fetch(i, init),
): ApiClient {
  async function call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const init: RequestInit = {
      method,
      credentials: "same-origin",
      headers,
      cache: "no-store",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchFn(path, init);
    if (res.status === 401) throw new UnauthorizedError();
    if (!res.ok) {
      let code: string | undefined;
      let field: string | undefined;
      try {
        const err = (await res.json()) as unknown;
        if (isObject(err) && typeof err["error"] === "string")
          code = err["error"];
        if (isObject(err) && typeof err["field"] === "string")
          field = err["field"];
      } catch {
        // No JSON body.
      }
      throw new ApiError(res.status, code, field);
    }
    return res;
  }

  async function json<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await call(method, path, body);
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  return {
    ...phase3Api(json),
    ...registryApi(json),
    async me() {
      const res = await call("GET", "/api/me");
      const body = (await res.json()) as unknown;
      if (!isObject(body) || typeof body["displayName"] !== "string") {
        throw new ApiError(res.status);
      }
      return {
        displayName: body["displayName"],
        role: body["role"] === "admin" ? "admin" : "user",
      };
    },
    users: () => json("GET", "/api/users"),
    patchUser: (id, patch) =>
      json("PATCH", `/api/users/${encodeURIComponent(id)}`, patch),
    deleteUser: (id) => json("DELETE", `/api/users/${encodeURIComponent(id)}`),
    myUsage: () => json("GET", "/api/me/usage"),
    usage: (id) => json("GET", `/api/users/${encodeURIComponent(id)}/usage`),
    setLimits: (id, limits) =>
      json("PUT", `/api/users/${encodeURIComponent(id)}/limits`, limits),
    limitDefaults: () => json("GET", "/api/limits/defaults"),
    setLimitDefaults: (limits) => json("PUT", "/api/limits/defaults", limits),
    watchTiming: () => json("GET", "/api/watch-timing"),
    setWatchTiming: (integration, change) =>
      json(
        "PUT",
        `/api/watch-timing/${encodeURIComponent(integration)}`,
        change,
      ),
    putInternalHosts: (id, hostnames) =>
      json("PUT", `/api/users/${encodeURIComponent(id)}/internal-hosts`, {
        hostnames,
      }),
    invites: () => json("GET", "/api/invites"),
    createInvite: () => json("POST", "/api/invites", {}),
    revokeInvite: (id) =>
      json("DELETE", `/api/invites/${encodeURIComponent(id)}`),
    async logout() {
      await call("POST", "/auth/logout");
    },
    async integrations() {
      const res = await call("GET", "/api/integrations");
      const body = (await res.json()) as unknown;
      if (!isObject(body) || !Array.isArray(body["integrations"])) {
        throw new ApiError(res.status);
      }
      return body["integrations"] as IntegrationStatus[];
    },
    async lineLoginStart(replace) {
      const res = await call("POST", "/api/integrations/line/login", {
        replace,
      });
      return asLoginState(await res.json(), res.status);
    },
    async lineLoginState() {
      const res = await call("GET", "/api/integrations/line/login");
      return asLoginState(await res.json(), res.status);
    },
    async lineLoginCancel() {
      const res = await call("POST", "/api/integrations/line/login/cancel", {});
      return asLoginState(await res.json(), res.status);
    },
    async signIn(integration, user, password, replace) {
      const res = await call(
        "POST",
        `/api/integrations/${encodeURIComponent(integration)}/login`,
        { user, password, replace },
      );
      return asLoginState(await res.json(), res.status);
    },
    async signInState(integration) {
      const res = await call(
        "GET",
        `/api/integrations/${encodeURIComponent(integration)}/login`,
      );
      return asLoginState(await res.json(), res.status);
    },
    async signOut(integration) {
      const res = await call(
        "POST",
        `/api/integrations/${encodeURIComponent(integration)}/login/cancel`,
        {},
      );
      return asLoginState(await res.json(), res.status);
    },
  };
}

export const api = createApiClient();
