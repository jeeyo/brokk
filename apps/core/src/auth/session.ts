// The owner's login session: a row in `sessions` and a signed cookie that
// holds the row's id.
//
// Cookie: `brokk_session`, HttpOnly, Secure, SameSite=Lax, 30 days. Its
// value is `<session id>.<HMAC-SHA256 of the id with BROKK_SESSION_KEY>`.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { now } from "../clock.js";

export const SESSION_COOKIE = "brokk_session";
export const SESSION_DAYS = 30;
export const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;

/** Phase 11: who a session belongs to. */
export interface SessionUser {
  id: string;
  role: "admin" | "user";
}

/** Tests and the first-admin default: today's single owner (migration 0013). */
export const FIRST_ADMIN: SessionUser = {
  id: "00000000-0000-4000-8000-000000000001",
  role: "admin",
};

export interface SessionRecord {
  id: string;
  subject: string;
  /** Phase 11: the signed-in user (a disabled user has no session). */
  user: SessionUser;
  /** The name the login service gave at login, or null. Kept in the row. */
  displayName: string | null;
  createdAt: Date;
  expiresAt: Date;
}

/** Where sessions are kept: the `sessions` table in production. */
export interface SessionStore {
  create(
    subject: string,
    displayName: string | null,
    createdAt: Date,
    expiresAt: Date,
    user?: SessionUser,
  ): Promise<SessionRecord>;
  find(id: string): Promise<SessionRecord | undefined>;
  delete(id: string): Promise<void>;
}

/** An in-memory store for tests. */
export class MemorySessionStore implements SessionStore {
  readonly rows = new Map<string, SessionRecord>();

  async create(
    subject: string,
    displayName: string | null,
    createdAt: Date,
    expiresAt: Date,
    user: SessionUser = FIRST_ADMIN,
  ): Promise<SessionRecord> {
    const row = {
      id: crypto.randomUUID(),
      subject,
      user,
      displayName,
      createdAt,
      expiresAt,
    };
    this.rows.set(row.id, row);
    return row;
  }

  async find(id: string): Promise<SessionRecord | undefined> {
    return this.rows.get(id);
  }

  async delete(id: string): Promise<void> {
    this.rows.delete(id);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function sign(key: Buffer, value: string): string {
  return createHmac("sha256", key).update(value).digest("base64url");
}

/** Returns the signed value, or undefined if the signature does not match. */
export function verify(key: Buffer, signed: string): string | undefined {
  const dot = signed.lastIndexOf(".");
  if (dot <= 0) return undefined;
  const value = signed.slice(0, dot);
  const given = Buffer.from(signed.slice(dot + 1));
  const expected = Buffer.from(sign(key, value));
  if (given.length !== expected.length || !timingSafeEqual(given, expected))
    return undefined;
  return value;
}

/** Parses a Cookie header into name/value pairs. First occurrence wins. */
export function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || out.has(name)) continue;
    let v = part.slice(eq + 1).trim();
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    try {
      out.set(name, decodeURIComponent(v));
    } catch {
      out.set(name, v);
    }
  }
  return out;
}

export interface CookieOptions {
  maxAgeSeconds: number;
  path?: string;
}

export function serializeCookie(
  name: string,
  value: string,
  opts: CookieOptions,
): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${opts.path ?? "/"}`,
    `Max-Age=${opts.maxAgeSeconds}`,
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
  ].join("; ");
}

export function appendSetCookie(reply: FastifyReply, cookie: string): void {
  const prev = reply.getHeader("set-cookie");
  if (prev === undefined) reply.header("set-cookie", cookie);
  else
    reply.header("set-cookie", [
      ...(Array.isArray(prev) ? prev : [String(prev)]),
      cookie,
    ]);
}

/** Reads, issues and clears the session cookie. */
export class Sessions {
  private readonly key: Buffer;
  private readonly store: SessionStore;

  constructor(key: Buffer, store: SessionStore) {
    this.key = key;
    this.store = store;
  }

  /** The request's valid session, or undefined. */
  async current(req: FastifyRequest): Promise<SessionRecord | undefined> {
    const raw = parseCookies(req.headers.cookie).get(SESSION_COOKIE);
    if (!raw) return undefined;
    const id = verify(this.key, raw);
    if (!id || !UUID.test(id)) return undefined;
    const row = await this.store.find(id);
    if (!row || row.expiresAt.getTime() <= now().getTime()) return undefined;
    return row;
  }

  /** Creates a session row, with the login service's name, and sets the cookie. */
  async start(
    reply: FastifyReply,
    subject: string,
    displayName: string | null = null,
    user: SessionUser = FIRST_ADMIN,
  ): Promise<SessionRecord> {
    const createdAt = now();
    const row = await this.store.create(
      subject,
      displayName,
      createdAt,
      new Date(createdAt.getTime() + SESSION_MS),
      user,
    );
    appendSetCookie(
      reply,
      serializeCookie(SESSION_COOKIE, `${row.id}.${sign(this.key, row.id)}`, {
        maxAgeSeconds: SESSION_MS / 1000,
      }),
    );
    return row;
  }

  /** Deletes the request's session row, if any, and clears the cookie. */
  async end(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const row = await this.current(req);
    if (row) await this.store.delete(row.id);
    appendSetCookie(
      reply,
      serializeCookie(SESSION_COOKIE, "", { maxAgeSeconds: 0 }),
    );
  }
}
