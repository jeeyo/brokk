// What brokk-core uses to call any integration. Every failure is an
// IntegrationError: the server's error code, or `unavailable` for a network
// failure, a timeout or an answer that is not the interface's.
import { tracedFetch } from "@brokk/telemetry";
import { IntegrationError, isErrorCode } from "./errors.js";
import { isAccount } from "./accounts.js";
import {
  PURGE_TIMEOUT_MS,
  READ_TIMEOUT_MS,
  type ActionResponse,
  type CapabilityDeclaration,
  type IntegrationHealth,
  type LoginCredentials,
  type LoginStatus,
  type PurgeResponse,
} from "./types.js";

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface IntegrationClientOptions {
  /** For example http://brokk-line.brokk.svc.cluster.local:8080 */
  baseUrl: string;
  token: string;
  /** The integration's name (kept for callers; the routes no longer carry it). */
  integration: string;
  /** Default: tracedFetch from @brokk/telemetry. */
  fetch?: FetchLike;
  /** Default READ_TIMEOUT_MS (10 s); also used for every call but purge. */
  timeoutMs?: number;
  /** Default PURGE_TIMEOUT_MS (30 s). */
  purgeTimeoutMs?: number;
}

export interface BinaryReadResult {
  bytes: Uint8Array;
  contentType: string;
}

/** The calls about one account (Phase 11: a brokk user's id). */
export interface AccountClient {
  readonly account: string;
  /** That account's state: `needs_login` before it signs in. */
  health(): Promise<IntegrationHealth>;
  /** A read with `output: "json"`; resolves to its `result`. A slow read (LINE's check_in) may wait longer than the default. */
  read<T = unknown>(
    name: string,
    input: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
  /** A read with `output: "binary"`. */
  readBinary(
    name: string,
    input: Record<string, unknown>,
  ): Promise<BinaryReadResult>;
  action<T = Record<string, unknown>>(
    name: string,
    proposalId: string,
    fields: Record<string, unknown>,
  ): Promise<ActionResponse<T>>;
  /** `credentials` only for `login: "password"`. */
  startLogin(
    replace?: boolean,
    credentials?: LoginCredentials,
  ): Promise<LoginStatus>;
  getLogin(): Promise<LoginStatus>;
  /** Ends a login in progress, or signs out (the account's state is removed). */
  cancelLogin(): Promise<LoginStatus>;
  /** Signs the account out and removes all its state (brokk deleted the user). */
  forget(): Promise<void>;
}

export interface IntegrationClient {
  capabilities(): Promise<CapabilityDeclaration>;
  /** The process's own state. */
  health(): Promise<IntegrationHealth>;
  /** `before` is YYYY-MM-DD. */
  purge(before: string): Promise<PurgeResponse>;
  /** The calls about one account. Throws `bad_input` for an account that is not a uuid. */
  forAccount(account: string): AccountClient;
}

export function createIntegrationClient(
  options: IntegrationClientOptions,
): IntegrationClient {
  const doFetch = options.fetch ?? tracedFetch;
  const base = options.baseUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  const purgeTimeoutMs = options.purgeTimeoutMs ?? PURGE_TIMEOUT_MS;

  async function call(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body: unknown,
    timeout: number,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.token}`,
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new IntegrationError("unavailable");
    }
    if (response.ok) return response;
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new IntegrationError("unavailable");
    }
    const { error, field } = (parsed ?? {}) as {
      error?: unknown;
      field?: unknown;
    };
    if (!isErrorCode(error)) throw new IntegrationError("unavailable");
    throw new IntegrationError(
      error,
      typeof field === "string" ? field : undefined,
    );
  }

  async function callJson<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    timeout = timeoutMs,
  ): Promise<T> {
    const response = await call(method, path, body, timeout);
    try {
      return (await response.json()) as T;
    } catch {
      throw new IntegrationError("unavailable");
    }
  }

  const op = (name: string) => encodeURIComponent(name);

  function forAccount(account: string): AccountClient {
    if (!isAccount(account)) throw new IntegrationError("bad_input", "account");
    const at = `/v1/accounts/${account}`;
    return {
      account,
      health: () => callJson("GET", `${at}/health`),
      async read<T>(
        name: string,
        input: Record<string, unknown>,
        timeout?: number,
      ) {
        const body = await callJson<{ result: T }>(
          "POST",
          `${at}/reads/${op(name)}`,
          { input },
          timeout ?? timeoutMs,
        );
        return body.result;
      },
      async readBinary(name, input) {
        const response = await call(
          "POST",
          `${at}/reads/${op(name)}`,
          { input },
          timeoutMs,
        );
        try {
          const bytes = new Uint8Array(await response.arrayBuffer());
          return {
            bytes,
            contentType:
              response.headers.get("content-type") ??
              "application/octet-stream",
          };
        } catch {
          throw new IntegrationError("unavailable");
        }
      },
      action: (name, proposalId, fields) =>
        callJson("POST", `${at}/actions/${op(name)}`, { proposalId, fields }),
      startLogin: (replace = false, credentials?: LoginCredentials) =>
        callJson("POST", `${at}/login`, { replace, ...(credentials ?? {}) }),
      getLogin: () => callJson("GET", `${at}/login`),
      cancelLogin: () => callJson("POST", `${at}/login/cancel`, {}),
      forget: async () => {
        await callJson("DELETE", at);
      },
    };
  }

  return {
    capabilities: () => callJson("GET", "/v1/capabilities"),
    health: () => callJson("GET", "/v1/health"),
    purge: (before) =>
      callJson("POST", "/v1/purge", { before }, purgeTimeoutMs),
    forAccount,
  };
}
