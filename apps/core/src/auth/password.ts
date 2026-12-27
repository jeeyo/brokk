// Login with a username and password (BROKK_LOGIN=password), for use until
// the login service (OIDC, auth/oidc.ts) is set up. One account: the owner,
// BROKK_OWNER_USERNAME, whose password is kept only as an scrypt hash
// (BROKK_OWNER_PASSWORD_HASH).
//
// GET  /auth/login   sends the browser to the login page (/login), keeping
//                    the page asked for.
// POST /auth/login   {username, password, returnTo?}: 200 {returnTo} and a
//                    session on a match; 401 {error: "wrong_login"}
//                    otherwise; 429 {error: "too_many_attempts"} after 5
//                    failures in 15 minutes. Behind the same-origin check.
// POST /auth/logout  ends the session.
//
// Making a hash: pipe the password into this file, run directly:
//   printf %s "$PASSWORD" | node apps/core/dist/auth/password.js
// It prints `scrypt$N$r$p$salt$hash` and nothing else.

import {
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
  type ScryptOptions,
} from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { safeReturnTo } from "./oidc.js";
import { FIRST_ADMIN, type Sessions } from "./session.js";
import type { LoginDirectory, LoginFound } from "../users/store.js";

const N = 16384;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_INPUT = 1024;

function scrypt(
  password: string,
  salt: Buffer,
  keyLength: number,
  options: ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, options, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

/** `scrypt$N$r$p$salt$hash`, salt and hash in base64. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/** True when `password` matches `stored`; false for any malformed hash. */
export async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [n, r, p] = parts.slice(1, 4).map(Number);
  if (!n || !r || !p) return false;
  const salt = Buffer.from(parts[4] as string, "base64");
  const expected = Buffer.from(parts[5] as string, "base64");
  if (salt.length === 0 || expected.length === 0) return false;
  const key = await scrypt(password, salt, expected.length, {
    N: n,
    r,
    p,
    maxmem: 256 * n * r + 1024 * 1024,
  });
  return timingSafeEqual(key, expected);
}

export type PasswordOutcome = "owner" | "refused" | "limited";

export interface PasswordLoginDeps {
  config: {
    password: { username: string; hash: string };
    ownerSubject: string;
  };
  sessions: Sessions;
  /**
   * Phase 11: the users' logins. Without one (tests), the deployment's
   * single owner is the only login, as before.
   */
  directory?: LoginDirectory;
  onOutcome?: (outcome: PasswordOutcome) => void;
  now?: () => number;
}

export class PasswordLogin {
  private readonly deps: PasswordLoginDeps;
  private failures: number[] = [];

  constructor(deps: PasswordLoginDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private limited(): boolean {
    const since = this.now() - FAILURE_WINDOW_MS;
    this.failures = this.failures.filter((t) => t > since);
    return this.failures.length >= MAX_FAILURES;
  }

  page(req: FastifyRequest, reply: FastifyReply): FastifyReply {
    const returnTo = safeReturnTo(
      (req.query as Record<string, unknown> | undefined)?.["returnTo"],
    );
    const query =
      returnTo === "/" ? "" : `?returnTo=${encodeURIComponent(returnTo)}`;
    return reply.redirect(`/login${query}`, 302);
  }

  async login(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
    if (this.limited()) {
      this.deps.onOutcome?.("limited");
      return reply.code(429).send({ error: "too_many_attempts" });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = body["username"];
    const password = body["password"];
    if (
      typeof username !== "string" ||
      typeof password !== "string" ||
      username.length > MAX_INPUT ||
      password.length > MAX_INPUT
    ) {
      return reply.code(400).send({ error: "bad_input" });
    }
    const { username: owner, hash: ownerHash } = this.deps.config.password;
    let found: LoginFound | undefined;
    if (this.deps.directory) {
      found = await this.deps.directory.password(username);
    } else if (
      username.length === owner.length &&
      timingSafeEqual(Buffer.from(username), Buffer.from(owner))
    ) {
      found = { user: FIRST_ADMIN, displayName: owner, hash: ownerHash };
    }
    // Always check a password, so an unknown username takes as long.
    const passwordOk = await verifyPassword(password, found?.hash ?? ownerHash);
    if (!found?.hash || !passwordOk) {
      this.failures.push(this.now());
      this.deps.onOutcome?.("refused");
      return reply.code(401).send({ error: "wrong_login" });
    }
    this.failures = [];
    await this.deps.sessions.start(
      reply,
      this.deps.directory
        ? `password:${username.toLowerCase()}`
        : this.deps.config.ownerSubject,
      found.displayName,
      found.user,
    );
    this.deps.onOutcome?.("owner");
    return reply.send({ returnTo: safeReturnTo(body["returnTo"]) });
  }

  async logout(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    await this.deps.sessions.end(req, reply);
    return reply.code(204).send();
  }

  register(app: FastifyInstance): void {
    app.get("/auth/login", (req, reply) => this.page(req, reply));
    app.post("/auth/login", (req, reply) => this.login(req, reply));
    app.post("/auth/logout", (req, reply) => this.logout(req, reply));
  }
}

if (import.meta.main) {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const password = Buffer.concat(chunks).toString("utf8");
  if (password.length === 0) {
    process.stderr.write("password.js: pipe the password in on stdin\n");
    process.exit(1);
  }
  process.stdout.write(`${await hashPassword(password)}\n`);
}
