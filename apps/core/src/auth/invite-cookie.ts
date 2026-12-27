// Phase 11: the invite a person is accepting through the identity provider.
// /api/invites/{token}/oidc sets this signed cookie (10 minutes) and sends
// them to sign in; the OIDC callback reads it and makes their user.

import type { FastifyReply, FastifyRequest } from "fastify";
import {
  appendSetCookie,
  parseCookies,
  serializeCookie,
  sign,
  verify,
} from "./session.js";

export const INVITE_COOKIE = "brokk_invite";
const INVITE_COOKIE_SECONDS = 600;

export function setInviteCookie(
  reply: FastifyReply,
  key: Buffer,
  token: string,
): void {
  appendSetCookie(
    reply,
    serializeCookie(INVITE_COOKIE, `${token}.${sign(key, token)}`, {
      maxAgeSeconds: INVITE_COOKIE_SECONDS,
    }),
  );
}

export function inviteFromCookie(
  req: FastifyRequest,
  key: Buffer,
): string | undefined {
  const raw = parseCookies(req.headers.cookie).get(INVITE_COOKIE);
  return raw ? verify(key, raw) : undefined;
}
