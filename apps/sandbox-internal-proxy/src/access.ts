// Who may open what (Phase 7 addendum, "The internal proxy", steps 2 to 5).
// The hostname is checked here and never logged, spanned or counted: a
// refused hostname can be chosen by a model and hold chat text.

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type postgres from "postgres";

export type Outcome =
  | "allowed"
  | "no_token"
  | "unknown_token"
  | "not_listed"
  | "bad_port"
  | "bad_request"
  | "upstream_failed"
  | "too_many";

export const INTERNAL_PORT = 443;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A CONNECT target `host:port`, or the refusal. */
export function parseTarget(
  target: string | undefined,
): { host: string; port: number } | { refused: "bad_port" | "bad_request" } {
  if (!target || target.length > 300) return { refused: "bad_request" };
  const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(target);
  const plain = /^([^:]+):(\d+)$/.exec(target);
  const m = v6 ?? plain;
  if (!m?.[1] || !m[2]) return { refused: "bad_request" };
  const port = Number(m[2]);
  if (port !== INTERNAL_PORT) return { refused: "bad_port" };
  const host = m[1].toLowerCase();
  if (v6 || isIP(host) !== 0) return { refused: "bad_request" };
  if (host.length > 253 || !host.split(".").every((l) => LABEL.test(l)))
    return { refused: "bad_request" };
  return { host, port };
}

/** The token from `Proxy-Authorization: Basic base64("sandbox:" + 64 hex)`, or undefined. */
export function tokenOf(
  header: string | string[] | undefined,
): string | undefined {
  if (typeof header !== "string") return undefined;
  const m = /^Basic\s+([A-Za-z0-9+/=]{1,200})$/i.exec(header.trim());
  if (!m?.[1]) return undefined;
  const decoded = Buffer.from(m[1], "base64").toString("utf8");
  const t = /^sandbox:([0-9a-f]{64})$/.exec(decoded);
  return t?.[1];
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export interface Access {
  botId: string;
  hostnames: string[];
}

/** Looks a token's hash up in the view; one query per CONNECT. */
export type AccessLookup = (tokenHash: Buffer) => Promise<Access | undefined>;

export function dbLookup(sql: postgres.Sql): AccessLookup {
  return async (tokenHash) => {
    const rows = await sql<{ bot_id: string; home_access: string[] }[]>`
      select bot_id, home_access from home_proxy_access where token_hash = ${tokenHash}`;
    const r = rows[0];
    return r ? { botId: r.bot_id, hostnames: r.home_access } : undefined;
  };
}

/** Step 5: exactly on the list (lower-cased). */
export function listed(access: Access, host: string): boolean {
  return access.hostnames.some((h) => h.toLowerCase() === host);
}
