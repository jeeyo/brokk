// Login with the cluster's login service (Pocket-ID) by OpenID Connect,
// authorization code flow with PKCE.
//
// GET /auth/login     sends the browser to the login service.
// GET /auth/callback  completes login. A session row is created only when
//                     the account's subject equals BROKK_OWNER_SUBJECT;
//                     any other account sees "not allowed" and nothing is
//                     created.
// POST /auth/logout   ends the session (behind the same-origin check).

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as client from "openid-client";
import type { Config } from "../config.js";
import type { LoginDirectory, LoginFound } from "../users/store.js";
import { inviteFromCookie } from "./invite-cookie.js";
import {
  appendSetCookie,
  parseCookies,
  serializeCookie,
  sign,
  verify,
  FIRST_ADMIN,
  type Sessions,
} from "./session.js";

/** Holds the PKCE verifier, state and nonce between login and callback. */
export const LOGIN_COOKIE = "brokk_login";
const LOGIN_COOKIE_SECONDS = 10 * 60;

export type LoginOutcome = "owner" | "refused" | "failed";

export interface LoginDeps {
  config: Pick<Config, "publicUrl" | "ownerSubject" | "sessionKey"> & {
    oidc: NonNullable<Config["oidc"]>;
  };
  sessions: Sessions;
  /** Phase 11: the users' logins; without one, the configured owner only. */
  directory?: LoginDirectory;
  /** Phase 11: makes the user for an invite accepted through the provider. */
  acceptInvite?: (
    token: string,
    subject: string,
    name: string,
  ) => Promise<LoginFound>;
  /** Called once per finished callback; used for telemetry. */
  onOutcome?: (outcome: LoginOutcome) => void;
  /**
   * Tests only: answers the calls to the login service in-process (the login
   * fake's handler) instead of over the network.
   */
  fetch?: client.CustomFetch;
}

interface LoginState {
  state: string;
  nonce: string;
  verifier: string;
  /** Where to send the browser after login; a local path only. */
  returnTo?: string;
}

/**
 * Accepts only a local path such as "/integrations" or "/alerts?id=1".
 * Anything that could leave the site ("//host", "/\host", a scheme, spaces)
 * or point back into the login flow becomes "/".
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || value.length > 512) return "/";
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  if (/[\\\s]/.test(value)) return "/";
  if (value.startsWith("/auth/")) return "/";
  return value;
}

/**
 * The owner-only rule. A subject is let in only if it equals the configured
 * owner subject exactly.
 */
export function isOwner(
  subject: string | undefined,
  ownerSubject: string,
): boolean {
  return (
    typeof subject === "string" &&
    subject.length > 0 &&
    subject === ownerSubject
  );
}

function notAllowedPage(): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not allowed</title></head>
<body style="font-family:system-ui,sans-serif;padding:24px">
<h1>Not allowed</h1>
<p>This account may not use brokk.</p>
</body></html>`;
}

export class OidcLogin {
  private readonly deps: LoginDeps;
  private configuration: Promise<client.Configuration> | undefined;
  readonly redirectUri: string;

  constructor(deps: LoginDeps) {
    this.deps = deps;
    this.redirectUri = new URL(
      "/auth/callback",
      deps.config.publicUrl,
    ).toString();
  }

  /** Discovers the login service once; retried on the next login if it fails. */
  private discover(): Promise<client.Configuration> {
    if (!this.configuration) {
      const { issuer, clientId, clientSecret } = this.deps.config.oidc;
      // Plain http is accepted only when the issuer itself is configured as
      // http, which happens only with the local login fake.
      const execute =
        issuer.protocol === "http:" ? [client.allowInsecureRequests] : [];
      this.configuration = client
        .discovery(issuer, clientId, clientSecret, undefined, {
          execute,
          ...(this.deps.fetch ? { [client.customFetch]: this.deps.fetch } : {}),
        })
        .catch((err: unknown) => {
          this.configuration = undefined;
          throw err;
        });
    }
    return this.configuration;
  }

  async login(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    const configuration = await this.discover();
    const verifier = client.randomPKCECodeVerifier();
    const state: LoginState = {
      state: client.randomState(),
      nonce: client.randomNonce(),
      verifier,
      returnTo: safeReturnTo(
        (req.query as Record<string, unknown> | undefined)?.["returnTo"],
      ),
    };
    const url = client.buildAuthorizationUrl(configuration, {
      redirect_uri: this.redirectUri,
      scope: "openid profile",
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state: state.state,
      nonce: state.nonce,
    });
    const payload = Buffer.from(JSON.stringify(state)).toString("base64url");
    appendSetCookie(
      reply,
      serializeCookie(
        LOGIN_COOKIE,
        `${payload}.${sign(this.deps.config.sessionKey, payload)}`,
        {
          maxAgeSeconds: LOGIN_COOKIE_SECONDS,
          path: "/auth",
        },
      ),
    );
    return reply.redirect(url.toString(), 302);
  }

  private readLoginState(req: FastifyRequest): LoginState | undefined {
    const raw = parseCookies(req.headers.cookie).get(LOGIN_COOKIE);
    if (!raw) return undefined;
    const payload = verify(this.deps.config.sessionKey, raw);
    if (!payload) return undefined;
    try {
      const parsed = JSON.parse(
        Buffer.from(payload, "base64url").toString("utf8"),
      ) as LoginState;
      if (
        typeof parsed.state === "string" &&
        typeof parsed.nonce === "string" &&
        typeof parsed.verifier === "string"
      ) {
        return { ...parsed, returnTo: safeReturnTo(parsed.returnTo) };
      }
    } catch {
      // fall through
    }
    return undefined;
  }

  async callback(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    const loginState = this.readLoginState(req);
    appendSetCookie(
      reply,
      serializeCookie(LOGIN_COOKIE, "", { maxAgeSeconds: 0, path: "/auth" }),
    );
    if (!loginState) {
      this.deps.onOutcome?.("failed");
      return reply.redirect("/auth/login", 302);
    }

    let claims: client.IDToken | undefined;
    try {
      const configuration = await this.discover();
      const currentUrl = new URL(req.url, this.deps.config.publicUrl);
      const tokens = await client.authorizationCodeGrant(
        configuration,
        currentUrl,
        {
          pkceCodeVerifier: loginState.verifier,
          expectedState: loginState.state,
          expectedNonce: loginState.nonce,
          idTokenExpected: true,
        },
      );
      claims = tokens.claims();
    } catch {
      this.deps.onOutcome?.("failed");
      return reply
        .code(400)
        .type("text/plain")
        .send("Login did not complete. Try again.");
    }

    const subject = claims?.sub;
    const name = claims?.["name"];
    // Phase 11: a known subject is that user; an unknown one is let in only
    // with an open invite (the cookie /invite set), which makes the user.
    let found: LoginFound | undefined;
    if (this.deps.directory && typeof subject === "string" && subject) {
      found = await this.deps.directory.oidc(subject);
      const invite = inviteFromCookie(req, this.deps.config.sessionKey);
      if (!found && invite && this.deps.acceptInvite) {
        found = await this.deps
          .acceptInvite(invite, subject, typeof name === "string" ? name : "")
          .catch(() => undefined);
      }
    } else if (isOwner(subject, this.deps.config.ownerSubject)) {
      found = { user: FIRST_ADMIN, displayName: "" };
    }
    if (!found) {
      this.deps.onOutcome?.("refused");
      return reply
        .code(403)
        .type("text/html; charset=utf-8")
        .send(notAllowedPage());
    }

    // The name is kept in the session row (sessions.display_name), so
    // GET /api/me still returns it after a restart.
    await this.deps.sessions.start(
      reply,
      subject as string,
      typeof name === "string" && name ? name : null,
      found.user,
    );
    this.deps.onOutcome?.("owner");
    return reply.redirect(loginState.returnTo ?? "/", 302);
  }

  async logout(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    await this.deps.sessions.end(req, reply);
    return reply.code(204).send();
  }

  register(app: FastifyInstance): void {
    app.get("/auth/login", (req, reply) => this.login(req, reply));
    app.get("/auth/callback", (req, reply) => this.callback(req, reply));
    app.post("/auth/logout", (req, reply) => this.logout(req, reply));
  }
}
