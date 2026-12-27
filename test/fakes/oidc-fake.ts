// A stand-in login service (OpenID Connect provider) for tests and the local
// stack. It has two accounts, `owner` and `stranger`, and shows no login
// form: GET /authorize returns to the client at once, as the account chosen
// by, in order:
//   1. the `account` query setting on /authorize (unit tests that drive the
//      redirect themselves);
//   2. the account set for the next login by POST /control/next-account
//      with body {"account":"stranger"} (browser tests: a browser follows
//      the redirect from /auth/login itself, and Playwright does not run
//      route handlers on redirected requests, so it cannot add 1.). Used by
//      one /authorize, then cleared; POST /control/reset clears it too;
//   3. `owner`.
// GET /control/last-account tells which account the last /authorize used
// ({"account": null} before any), so a test can check it logged in as whom
// it meant to.
//
// Two ways to use it:
//   * createOidcFake(...)  an in-process fetch handler (Request -> Response),
//                          for unit tests that pass it to openid-client as
//                          its fetch, with no network socket.
//   * startOidcFake(...)   the same handler behind an HTTP server.
//
// Run directly:  node test/fakes/oidc-fake.ts
// Settings (all optional):
//   OIDC_FAKE_PORT           default 9090
//   OIDC_FAKE_HOST           default 0.0.0.0
//   OIDC_FAKE_ISSUER         default http://localhost:<port>
//   OIDC_FAKE_CLIENT_ID      default brokk-dev
//   OIDC_FAKE_CLIENT_SECRET  default brokk-dev-secret
//
// Only for tests: keys are made fresh at each start and nothing is checked
// beyond what a client relying on this service needs.

import {
  createHash,
  createSign,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serveHandler } from "./serve.ts";

export interface FakeAccount {
  sub: string;
  name: string;
  email: string;
}

export const accounts: Readonly<Record<"owner" | "stranger", FakeAccount>> = {
  owner: {
    sub: "fake-owner-subject",
    name: "Owner",
    email: "owner@example.test",
  },
  stranger: {
    sub: "fake-stranger-subject",
    name: "Stranger",
    email: "stranger@example.test",
  },
};

export type AccountName = keyof typeof accounts;

export interface OidcFakeHandlerOptions {
  issuer: string;
  clientId?: string;
  clientSecret?: string;
}

export interface OidcFakeHandler {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Answers one request. Usable as a `fetch` replacement. */
  handle(request: Request): Promise<Response>;
  /** Sets the account for the next /authorize without an `account` setting. */
  setNextAccount(account: AccountName | undefined): void;
  /** A `fetch`-shaped function that sends every call to `handle`. */
  fetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}

interface PendingCode {
  account: FakeAccount;
  redirectUri: string;
  nonce: string | undefined;
  codeChallenge: string | undefined;
  codeChallengeMethod: string | undefined;
  expiresAt: number;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

export function createOidcFake(
  options: OidcFakeHandlerOptions,
): OidcFakeHandler {
  const issuer = options.issuer.replace(/\/+$/, "");
  const clientId = options.clientId ?? "brokk-dev";
  const clientSecret = options.clientSecret ?? "brokk-dev-secret";

  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const kid = randomUUID();
  const publicJwk = {
    ...publicKey.export({ format: "jwk" }),
    kid,
    alg: "RS256",
    use: "sig",
  };

  const codes = new Map<string, PendingCode>();
  const accessTokens = new Map<string, FakeAccount>();
  let nextAccount: AccountName | undefined;
  let lastAccount: AccountName | null = null;

  function isAccountName(name: unknown): name is AccountName {
    return name === "owner" || name === "stranger";
  }

  function signJwt(claims: Record<string, unknown>): string {
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
    const payload = b64url(JSON.stringify(claims));
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${payload}`);
    return `${header}.${payload}.${signer.sign(privateKey).toString("base64url")}`;
  }

  const metadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
    userinfo_endpoint: `${issuer}/userinfo`,
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    scopes_supported: ["openid", "profile", "email"],
    token_endpoint_auth_methods_supported: [
      "client_secret_basic",
      "client_secret_post",
    ],
    code_challenge_methods_supported: ["S256"],
    grant_types_supported: ["authorization_code"],
  };

  function authorize(url: URL): Response {
    const q = url.searchParams;
    const redirectUri = q.get("redirect_uri");
    if (q.get("client_id") !== clientId || !redirectUri) {
      return json(400, { error: "invalid_request" });
    }
    const accountName = q.get("account") ?? nextAccount ?? "owner";
    // The control setting is for one login only, even a failed one.
    nextAccount = undefined;
    if (!isAccountName(accountName)) {
      return json(400, {
        error: "invalid_request",
        error_description: "unknown account",
      });
    }
    if (q.get("response_type") !== "code")
      return json(400, { error: "unsupported_response_type" });
    lastAccount = accountName;
    const code = b64url(randomBytes(24));
    codes.set(code, {
      account: accounts[accountName],
      redirectUri,
      nonce: q.get("nonce") ?? undefined,
      codeChallenge: q.get("code_challenge") ?? undefined,
      codeChallengeMethod: q.get("code_challenge_method") ?? undefined,
      expiresAt: Date.now() + 60_000,
    });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    const state = q.get("state");
    if (state !== null) back.searchParams.set("state", state);
    back.searchParams.set("iss", issuer);
    return new Response(null, {
      status: 302,
      headers: { location: back.toString() },
    });
  }

  function clientFrom(
    request: Request,
    form: URLSearchParams,
  ): [string | null, string | null] {
    const auth = request.headers.get("authorization");
    if (auth?.startsWith("Basic ")) {
      const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i < 0) return [null, null];
      return [
        decodeURIComponent(decoded.slice(0, i)),
        decodeURIComponent(decoded.slice(i + 1)),
      ];
    }
    return [form.get("client_id"), form.get("client_secret")];
  }

  async function token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const [id, secret] = clientFrom(request, form);
    if (id !== clientId || secret !== clientSecret)
      return json(401, { error: "invalid_client" });
    if (form.get("grant_type") !== "authorization_code") {
      return json(400, { error: "unsupported_grant_type" });
    }
    const code = form.get("code") ?? "";
    const pending = codes.get(code);
    codes.delete(code);
    if (!pending || pending.expiresAt < Date.now())
      return json(400, { error: "invalid_grant" });
    if (form.get("redirect_uri") !== pending.redirectUri) {
      return json(400, {
        error: "invalid_grant",
        error_description: "redirect_uri",
      });
    }
    if (pending.codeChallenge !== undefined) {
      const verifier = form.get("code_verifier") ?? "";
      const expected = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      if (
        pending.codeChallengeMethod !== "S256" ||
        expected !== pending.codeChallenge
      ) {
        return json(400, { error: "invalid_grant", error_description: "pkce" });
      }
    }
    const now = Math.floor(Date.now() / 1000);
    const claims: Record<string, unknown> = {
      iss: issuer,
      sub: pending.account.sub,
      aud: clientId,
      iat: now,
      exp: now + 300,
      auth_time: now,
      name: pending.account.name,
      email: pending.account.email,
    };
    if (pending.nonce !== undefined) claims["nonce"] = pending.nonce;
    const accessToken = b64url(randomBytes(24));
    accessTokens.set(accessToken, pending.account);
    return json(200, {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 300,
      id_token: signJwt(claims),
      scope: "openid profile email",
    });
  }

  function userinfo(request: Request): Response {
    const auth = request.headers.get("authorization") ?? "";
    const account = auth.startsWith("Bearer ")
      ? accessTokens.get(auth.slice(7))
      : undefined;
    if (!account) return json(401, { error: "invalid_token" });
    return json(200, {
      sub: account.sub,
      name: account.name,
      email: account.email,
    });
  }

  async function setNext(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { error: "invalid_request" });
    }
    const account = (body as { account?: unknown } | null)?.account;
    if (!isAccountName(account)) {
      return json(400, {
        error: "invalid_request",
        error_description: "unknown account",
      });
    }
    nextAccount = account;
    return new Response(null, { status: 204 });
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    switch (`${request.method} ${url.pathname}`) {
      case "POST /control/next-account":
        return setNext(request);
      case "POST /control/reset":
        nextAccount = undefined;
        lastAccount = null;
        return new Response(null, { status: 204 });
      case "GET /control/last-account":
        return json(200, { account: lastAccount });
      case "GET /.well-known/openid-configuration":
        return json(200, metadata);
      case "GET /jwks":
        return json(200, { keys: [publicJwk] });
      case "GET /authorize":
        return authorize(url);
      case "POST /token":
        return token(request);
      case "GET /userinfo":
        return userinfo(request);
      case "GET /healthz":
        return json(200, { ok: true });
      default:
        return json(404, { error: "not_found" });
    }
  }

  return {
    issuer,
    clientId,
    clientSecret,
    handle,
    setNextAccount(account) {
      nextAccount = account;
    },
    fetch: (input, init) => handle(new Request(input, init)),
  };
}

// ---------------------------------------------------------------------------
// HTTP server

export interface OidcFakeServerOptions {
  port?: number;
  host?: string;
  /** Default: http://<host or localhost>:<port>. */
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
}

export interface OidcFakeServer extends OidcFakeHandler {
  server: Server;
  close(): Promise<void>;
}

export async function startOidcFake(
  options: OidcFakeServerOptions = {},
): Promise<OidcFakeServer> {
  const host = options.host ?? "127.0.0.1";
  // The issuer depends on the port, known only after listening; requests
  // cannot arrive before then.
  const ref: { fake?: OidcFakeHandler } = {};
  const server = serveHandler(
    (request) => (ref.fake as OidcFakeHandler).handle(request),
    () => (ref.fake as OidcFakeHandler).issuer,
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const fake = createOidcFake({
    issuer:
      options.issuer ??
      `http://${host === "0.0.0.0" ? "localhost" : host}:${port}`,
    ...(options.clientId ? { clientId: options.clientId } : {}),
    ...(options.clientSecret ? { clientSecret: options.clientSecret } : {}),
  });
  ref.fake = fake;
  return {
    ...fake,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

if (import.meta.main) {
  const port = Number(process.env["OIDC_FAKE_PORT"] ?? 9090);
  const fake = await startOidcFake({
    port,
    host: process.env["OIDC_FAKE_HOST"] ?? "0.0.0.0",
    issuer: process.env["OIDC_FAKE_ISSUER"] ?? `http://localhost:${port}`,
    ...(process.env["OIDC_FAKE_CLIENT_ID"]
      ? { clientId: process.env["OIDC_FAKE_CLIENT_ID"] }
      : {}),
    ...(process.env["OIDC_FAKE_CLIENT_SECRET"]
      ? { clientSecret: process.env["OIDC_FAKE_CLIENT_SECRET"] }
      : {}),
  });
  console.log(`oidc-fake listening on port ${port}, issuer ${fake.issuer}`);
  const stop = () => {
    void fake.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
