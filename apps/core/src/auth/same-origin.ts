// Refuses a state-changing request (POST, PUT, PATCH, DELETE) unless its
// Origin header equals BROKK_PUBLIC_URL's origin and it carries a valid
// owner session. Either failure answers 403. Used by every state-changing
// route: logout now; Approve, Confirm and remote view in later phases.
// The one exception is the password login (POST /auth/login), which has no
// session yet: it needs the right Origin only.

import type { FastifyReply, FastifyRequest } from "fastify";
import type { SessionRecord } from "./session.js";

/** The password login: the one state-changing path allowed without a session. */
export const LOGIN_PATH = "/auth/login";

export const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface SessionReader {
  current(req: FastifyRequest): Promise<SessionRecord | undefined>;
}

/** The invite page's two POSTs (routes/users.ts). */
const INVITE_PATH = /^\/api\/invites\/[A-Za-z0-9_-]{20,100}\/(accept|oidc)$/;

export type SameOriginResult =
  "allowed" | "not-state-changing" | "wrong-origin" | "no-session";

/** The decision alone, without a request; exported for tests. */
export async function checkSameOrigin(
  req: FastifyRequest,
  publicOrigin: string,
  sessions: SessionReader,
): Promise<SameOriginResult> {
  if (!STATE_CHANGING.has(req.method)) return "not-state-changing";
  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin !== publicOrigin)
    return "wrong-origin";
  if (req.method === "POST" && req.url.split("?")[0] === LOGIN_PATH)
    return "allowed";
  // Phase 11: accepting an invite comes before any session (same origin still).
  if (req.method === "POST" && INVITE_PATH.test(req.url.split("?")[0] ?? ""))
    return "allowed";
  const session = await sessions.current(req);
  if (!session) return "no-session";
  return "allowed";
}

/** A Fastify onRequest hook enforcing the rule. */
export function sameOriginHook(publicOrigin: string, sessions: SessionReader) {
  return async function sameOrigin(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const result = await checkSameOrigin(req, publicOrigin, sessions);
    if (result === "wrong-origin" || result === "no-session") {
      await reply.code(403).send({ error: "forbidden" });
    }
  };
}
