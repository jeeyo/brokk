// Turns an integration's declaration and handlers into the HTTP routes of
// the integration interface, so each integration writes only its own logic.
//
//   GET  /healthz                       no token; 200 {"ok":true}
//   GET  /v1/capabilities               the declaration
//   GET  /v1/health                     the process's own state
//   POST /v1/purge                      {before} -> {deletedFiles, deletedDays}
//
// and per account (Phase 11: a brokk user's id, a uuid; the integration
// never learns a name), under /v1/accounts/{account}:
//
//   GET  /health                        that account's state
//   POST /reads/{name}                  {input} -> {result} or bytes
//   POST /actions/{name}                {proposalId, fields} -> {outcome, item}
//   POST /login                         {replace} -> 202 login state
//   GET  /login                         login state
//   POST /login/cancel                  login state
//
// and DELETE /v1/accounts/{account}: forget the account (sign out, remove
// its state), when brokk deletes the user. {forgotten: true}.
//
// Every /v1 route needs `Authorization: Bearer <token>`, compared in
// constant time. Every error body is {error, field?} and nothing else.
// Server spans continue the caller's trace; they carry no input, URL or body.
import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  SpanKind,
  SpanStatusCode,
  errorType,
  extractTraceContext,
  getLogger,
  getTracer,
  type Fields,
  type Span,
} from "@brokk/telemetry";
import { isAccount } from "./accounts.js";
import { IntegrationError, isErrorCode } from "./errors.js";
import {
  CREDENTIAL_MAX,
  INTEGRATION_PORT,
  ERROR_STATUS,
  type ActionResponse,
  type CapabilityDeclaration,
  type ErrorBody,
  type Input,
  type IntegrationHealth,
  type LoginCredentials,
  type LoginStatus,
  type PurgeResponse,
} from "./types.js";
import { checkInput, isDate } from "./validate.js";

/** What a read handler returns for `output: "binary"`. */
export interface BinaryResult {
  bytes: Uint8Array;
  contentType: string;
}

/** Returns the `result` value for a json read, or a BinaryResult for a binary one. Throws IntegrationError to answer with an error code. */
export type ReadHandler = (
  account: string,
  input: Input,
) => Promise<unknown> | unknown;

export type ActionHandler = (
  account: string,
  proposalId: string,
  fields: Input,
) => Promise<ActionResponse> | ActionResponse;

export type PurgeHandler = (before: string) => Promise<PurgeResponse>;

/** For integrations that declare `login: "qr"` or `login: "password"`. */
export interface LoginHandlers {
  /**
   * Throws IntegrationError `already_logged_in` or `login_in_progress`.
   * `credentials` is given exactly when the declaration says "password".
   */
  start(
    account: string,
    replace: boolean,
    credentials?: LoginCredentials,
  ): Promise<LoginStatus> | LoginStatus;
  get(account: string): Promise<LoginStatus> | LoginStatus;
  /**
   * Ends a login in progress; for `login: "password"`, forgets the saved
   * credentials (signs out). Signing out removes the account's state.
   */
  cancel(account: string): Promise<LoginStatus> | LoginStatus;
}

export interface IntegrationDefinition {
  declaration: CapabilityDeclaration;
  /** Hex, at least 32 bytes (64 characters). */
  token: string;
  /** The process's own state. */
  health(): Promise<IntegrationHealth> | IntegrationHealth;
  /** One account's state: `needs_login` for an account never signed in. */
  accountHealth(
    account: string,
  ): Promise<IntegrationHealth> | IntegrationHealth;
  /** One handler per declared read, by name. */
  reads?: Readonly<Record<string, ReadHandler>>;
  /** One handler per declared action, by name. */
  actions?: Readonly<Record<string, ActionHandler>>;
  /** Required when the declaration says `purge: true`. */
  purge?: PurgeHandler;
  /** Required when the declaration says `login: "qr"` or `"password"`. */
  login?: LoginHandlers;
  /**
   * DELETE /v1/accounts/{account}: signs the account out and removes its
   * state, when brokk deletes the user. Without it, `login.cancel` is
   * called (enough where cancel signs out).
   */
  forget?(account: string): Promise<void> | void;
}

export interface IntegrationServer {
  /** Answers one request. Usable in tests without a socket. */
  handle(request: Request): Promise<Response>;
  /** The same, as a node:http request listener. */
  listener(req: IncomingMessage, res: ServerResponse): void;
}

/** Largest request body accepted. */
export const MAX_BODY_BYTES = 1024 * 1024;

const TOKEN_PATTERN = /^[0-9a-fA-F]{64,}$/;

const log = getLogger("integration-api");

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function errorResponse(code: ErrorBody["error"], field?: string): Response {
  const body: ErrorBody =
    field === undefined ? { error: code } : { error: code, field };
  return json(ERROR_STATUS[code], body);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function isBinaryResult(value: unknown): value is BinaryResult {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as BinaryResult).bytes instanceof Uint8Array &&
    typeof (value as BinaryResult).contentType === "string"
  );
}

async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) {
    throw new IntegrationError("bad_input");
  }
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new IntegrationError("bad_input");
  }
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new IntegrationError("bad_input");
  }
  return value as Record<string, unknown>;
}

function validateDefinition(def: IntegrationDefinition): void {
  if (!TOKEN_PATTERN.test(def.token)) {
    throw new Error("integration token must be hex, at least 32 bytes");
  }
  const { declaration: d } = def;
  const reads = def.reads ?? {};
  const actions = def.actions ?? {};
  for (const r of d.reads) {
    if (!reads[r.name]) throw new Error(`no handler for read ${r.name}`);
  }
  for (const name of Object.keys(reads)) {
    if (!d.reads.some((r) => r.name === name)) {
      throw new Error(`read ${name} is not declared`);
    }
  }
  for (const a of d.actions) {
    if (!actions[a.name]) throw new Error(`no handler for action ${a.name}`);
  }
  for (const name of Object.keys(actions)) {
    if (!d.actions.some((a) => a.name === name)) {
      throw new Error(`action ${name} is not declared`);
    }
  }
  if (d.purge !== (def.purge !== undefined)) {
    throw new Error("purge handler and declaration disagree");
  }
  if ((d.login !== "none") !== (def.login !== undefined)) {
    throw new Error("login handlers and declaration disagree");
  }
}

interface Route {
  span: string;
  fields: Fields;
  run(request: Request): Promise<Response>;
}

export function createIntegrationServer(
  def: IntegrationDefinition,
): IntegrationServer {
  validateDefinition(def);
  const tokenDigest = digest(def.token);
  const { declaration } = def;
  const integration = declaration.integration;

  function authorized(request: Request): boolean {
    const header = request.headers.get("authorization") ?? "";
    const match = /^Bearer (.+)$/.exec(header);
    // Hashing first makes both sides the same length.
    return timingSafeEqual(digest(match?.[1] ?? ""), tokenDigest);
  }

  function route(method: string, path: string): Route | undefined {
    const base: Fields = { integration };
    if (path === "/v1/capabilities" && method === "GET") {
      return {
        span: "integration.capabilities",
        fields: base,
        run: async () => json(200, declaration),
      };
    }
    if (path === "/v1/health" && method === "GET") {
      return {
        span: "integration.health",
        fields: base,
        run: async () => json(200, await def.health()),
      };
    }
    if (path === "/v1/purge" && method === "POST" && def.purge) {
      const purge = def.purge;
      return {
        span: "integration.purge",
        fields: base,
        run: async (request) => {
          const body = asObject(await readJsonBody(request));
          for (const key of Object.keys(body)) {
            if (key !== "before") return errorResponse("bad_input", key);
          }
          if (!isDate(body["before"])) {
            return errorResponse("bad_input", "before");
          }
          return json(200, await purge(body["before"]));
        },
      };
    }
    const scoped = /^\/v1\/accounts\/([^/]+)(\/.*)?$/.exec(path);
    if (!scoped) return undefined;
    const account = scoped[1] ?? "";
    const rest = scoped[2] ?? "";
    if (!isAccount(account)) {
      return {
        span: "integration.account",
        fields: base,
        run: async () => errorResponse("bad_input", "account"),
      };
    }
    return accountRoute(method, rest, account, { ...base, "user.id": account });
  }

  function accountRoute(
    method: string,
    path: string,
    account: string,
    base: Fields,
  ): Route | undefined {
    if (path === "" && method === "DELETE") {
      return {
        span: "integration.forget",
        fields: base,
        run: async () => {
          if (def.forget) await def.forget(account);
          else await def.login?.cancel(account);
          return json(200, { forgotten: true });
        },
      };
    }
    if (path === "/health" && method === "GET") {
      return {
        span: "integration.account_health",
        fields: base,
        run: async () => json(200, await def.accountHealth(account)),
      };
    }
    const read = /^\/reads\/([^/]+)$/.exec(path);
    if (read && method === "POST") {
      const desc = declaration.reads.find((r) => r.name === read[1]);
      if (!desc) {
        return {
          span: "integration.read",
          fields: base,
          run: async () => errorResponse("unknown_read"),
        };
      }
      return {
        span: `integration.read ${desc.name}`,
        fields: { ...base, "read.name": desc.name },
        run: async (request) => {
          const body = asObject(await readJsonBody(request));
          const checked = checkInput(desc.input, body["input"] ?? {});
          if (!checked.ok) return errorResponse("bad_input", checked.field);
          const handler = def.reads?.[desc.name];
          if (!handler) return errorResponse("unknown_read");
          const result = await handler(account, checked.value);
          if (desc.output === "binary") {
            if (!isBinaryResult(result)) throw new Error("binary_expected");
            return new Response(result.bytes, {
              status: 200,
              headers: {
                "content-type": result.contentType,
                "content-length": String(result.bytes.byteLength),
                "cache-control": "no-store",
              },
            });
          }
          return json(200, { result });
        },
      };
    }
    const action = /^\/actions\/([^/]+)$/.exec(path);
    if (action && method === "POST") {
      const desc = declaration.actions.find((a) => a.name === action[1]);
      if (!desc) {
        return {
          span: "integration.action",
          fields: base,
          run: async () => errorResponse("unknown_action"),
        };
      }
      return {
        span: `integration.action ${desc.name}`,
        fields: base,
        run: async (request) => {
          const body = asObject(await readJsonBody(request));
          const proposalId = body["proposalId"];
          if (
            typeof proposalId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              proposalId,
            )
          ) {
            return errorResponse("bad_input", "proposalId");
          }
          const checked = checkInput(desc.input, body["fields"] ?? {});
          if (!checked.ok) return errorResponse("bad_input", checked.field);
          const handler = def.actions?.[desc.name];
          if (!handler) return errorResponse("unknown_action");
          return json(200, await handler(account, proposalId, checked.value));
        },
      };
    }
    const login = def.login;
    if (login && (path === "/login" || path === "/login/cancel")) {
      const span = `${integration}.login`;
      if (path === "/login" && method === "POST") {
        return {
          span,
          fields: base,
          run: async (request) => {
            const body = asObject(await readJsonBody(request));
            const allowed =
              declaration.login === "password"
                ? ["replace", "user", "password"]
                : ["replace"];
            for (const key of Object.keys(body)) {
              if (!allowed.includes(key))
                return errorResponse("bad_input", key);
            }
            const replace = body["replace"] ?? false;
            if (typeof replace !== "boolean") {
              return errorResponse("bad_input", "replace");
            }
            if (declaration.login !== "password") {
              return json(202, await login.start(account, replace));
            }
            // The values are never logged; only the field's name is.
            for (const key of ["user", "password"]) {
              const v = body[key];
              if (
                typeof v !== "string" ||
                !v.trim() ||
                v.length > CREDENTIAL_MAX
              )
                return errorResponse("bad_input", key);
            }
            return json(
              202,
              await login.start(account, replace, {
                user: (body["user"] as string).trim(),
                password: body["password"] as string,
              }),
            );
          },
        };
      }
      if (path === "/login" && method === "GET") {
        return {
          span,
          fields: base,
          run: async () => json(200, await login.get(account)),
        };
      }
      if (method === "POST") {
        return {
          span,
          fields: base,
          run: async () => json(200, await login.cancel(account)),
        };
      }
    }
    return undefined;
  }

  async function serve(span: Span, r: Route, request: Request) {
    let response: Response;
    try {
      response = await r.run(request);
    } catch (error) {
      if (error instanceof IntegrationError && isErrorCode(error.code)) {
        response = errorResponse(error.code, error.field);
      } else {
        span.setAttribute("error.type", errorType(error));
        log.error("integration.internal_error", {
          integration,
          "error.type": errorType(error),
        });
        response = errorResponse("internal");
      }
    }
    span.setAttribute("http.status_code", response.status);
    span.setAttribute("outcome", response.ok ? "ok" : "error");
    if (response.status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    return response;
  }

  async function handle(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const method = request.method.toUpperCase();
    if (pathname === "/healthz") {
      return method === "GET"
        ? json(200, { ok: true })
        : errorResponse("not_found");
    }
    if (!pathname.startsWith("/v1/")) return errorResponse("not_found");
    if (!authorized(request)) return errorResponse("unauthorized");
    const r = route(method, pathname);
    if (!r) return errorResponse("not_found");

    const parent = extractTraceContext(Object.fromEntries(request.headers));
    // Looked up per request: setupTelemetry may run after this module loads.
    const tracer = getTracer("@brokk/integration-api");
    return tracer.startActiveSpan(
      r.span,
      {
        kind: SpanKind.SERVER,
        attributes: { ...r.fields, "http.method": method },
      },
      parent,
      async (span) => {
        try {
          return await serve(span, r, request);
        } finally {
          span.end();
        }
      },
    );
  }

  return { handle, listener: toNodeListener(handle) };
}

/** Serves a fetch-style handler as a node:http request listener. */
export function toNodeListener(
  handle: (request: Request) => Promise<Response>,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const run = async () => {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "bad_input" }));
          req.destroy();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v))
          for (const item of v) headers.append(k, item);
      }
      const method = req.method ?? "GET";
      const hasBody = method !== "GET" && method !== "HEAD" && size > 0;
      const response = await handle(
        new Request(new URL(req.url ?? "/", "http://integration.invalid"), {
          method,
          headers,
          ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      const out: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        out[key] = value;
      });
      res.writeHead(response.status, out);
      if (response.body) {
        for await (const chunk of response.body) res.write(chunk);
      }
      res.end();
    };
    run().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal" }));
      } else {
        res.destroy();
      }
    });
  };
}

export interface ListenOptions {
  /** Default 8080. */
  port?: number;
  /** Default all interfaces. */
  host?: string;
}

/** Starts a node:http server for `server`. Resolves once it is listening. */
export function listen(
  server: IntegrationServer,
  options: ListenOptions = {},
): Promise<Server> {
  const http = createServer(server.listener);
  return new Promise((resolve, reject) => {
    http.once("error", reject);
    http.listen(options.port ?? INTEGRATION_PORT, options.host, () => {
      http.off("error", reject);
      resolve(http);
    });
  });
}
