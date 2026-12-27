// Shared pieces of the Phase 3 route files: the owner check, the error
// answers, and the checks on path and query values. Bodies are passed to the
// services unchecked (they check them and name the field).
//
// Every answer carries Cache-Control: no-store. A state-changing route has
// already passed the same-origin check (the server's onRequest hook) before
// it gets here; the owner check below is for every route, reads included.

import { errorType, getLogger } from "@brokk/telemetry";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  HTTPMethods,
} from "fastify";
import type { SessionReader } from "../../auth/same-origin.js";
import type { SessionUser } from "../../auth/session.js";
import { ownedKind } from "../ownership.js";
import { PAGE_MAX, ServiceError, type Services } from "../../services.js";

export interface RouteDeps {
  sessions: SessionReader;
  services: Services;
}

/** What a handler answers: a status and a JSON body (none for 204). */
export interface Answer {
  status: number;
  body?: unknown;
}

export const ok = (body: unknown): Answer => ({ status: 200, body });
export const created = (body: unknown): Answer => ({ status: 201, body });
export const accepted = (body: unknown): Answer => ({ status: 202, body });
export const noContent: Answer = { status: 204 };

/** A check of a path or query value failed: answered like a service refusal. */
export class InputError extends ServiceError {}

const log = getLogger("http.routes");

export async function isOwner(
  deps: Pick<RouteDeps, "sessions">,
  req: FastifyRequest,
): Promise<boolean> {
  return (await deps.sessions.current(req)) !== undefined;
}

/** Phase 11: the signed-in user of a request that passed route(). */
const requestUsers = new WeakMap<FastifyRequest, SessionUser>();

export function userOf(req: FastifyRequest): SessionUser {
  const u = requestUsers.get(req);
  if (!u) throw new ServiceError("unauthorized");
  return u;
}

/**
 * The user a route's `:id` belongs to; someone else's answers not_found.
 * For the few routes (run events, the screen upgrade) not made by route().
 */
export async function checkOwner(
  deps: { services?: Pick<Services, "owners"> },
  url: string,
  req: FastifyRequest,
  user: SessionUser,
): Promise<void> {
  const kind = ownedKind(url);
  if (!kind || !deps.services) return;
  const id = String((req.params as Record<string, unknown>)["id"] ?? "");
  const owner = await deps.services.owners.of(kind, id);
  if (owner !== user.id) throw new ServiceError("not_found");
}

export function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  reply.header("cache-control", "no-store");
  if (err instanceof ServiceError) {
    return reply
      .code(err.status)
      .send(
        err.field !== undefined
          ? { error: err.code, field: err.field }
          : { error: err.code },
      );
  }
  // Only the error's class: a message could carry data.
  log.error("http.route_failed", { "error.type": errorType(err) });
  return reply.code(500).send({ error: "internal" });
}

export type Handler = (req: FastifyRequest) => Promise<Answer>;

/**
 * Registers a JSON route for a signed-in user. Phase 11: a route whose
 * `:id` names a user's thing (http/ownership.ts) answers it only to that
 * user; anyone else gets 404 not_found.
 */
export function route(
  app: FastifyInstance,
  deps: Pick<RouteDeps, "sessions"> & { services?: Pick<Services, "owners"> },
  method: HTTPMethods,
  url: string,
  handler: Handler,
): void {
  app.route({
    method,
    url,
    handler: async (req, reply) => {
      reply.header("cache-control", "no-store");
      const session = await deps.sessions.current(req);
      if (!session) return reply.code(401).send({ error: "unauthorized" });
      requestUsers.set(req, session.user);
      try {
        await checkOwner(deps, url, req, session.user);
        const answer = await handler(req);
        if (answer.status === 204 || answer.body === undefined)
          return reply.code(answer.status).send();
        return reply.code(answer.status).send(answer.body);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INTEGRATION = /^[a-z][a-z0-9_-]{0,39}$/;

function params(req: FastifyRequest): Record<string, unknown> {
  return (req.params ?? {}) as Record<string, unknown>;
}

function queryOf(req: FastifyRequest): Record<string, unknown> {
  return (req.query ?? {}) as Record<string, unknown>;
}

/** A UUID path parameter; anything else is not a record: 404. */
export function idParam(req: FastifyRequest, name = "id"): string {
  const v = params(req)[name];
  if (typeof v !== "string" || !UUID.test(v)) throw new InputError("not_found");
  return v.toLowerCase();
}

export function integrationParam(req: FastifyRequest): string {
  const v = params(req)["integration"];
  if (typeof v !== "string" || !INTEGRATION.test(v))
    throw new InputError("not_found");
  return v;
}

function single(req: FastifyRequest, name: string): string | undefined {
  const v = queryOf(req)[name];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new InputError("bad_input", name);
  return v;
}

export function queryUuid(
  req: FastifyRequest,
  name: string,
): string | undefined {
  const v = single(req, name);
  if (v === undefined || v === "") return undefined;
  if (!UUID.test(v)) throw new InputError("bad_input", name);
  return v.toLowerCase();
}

export function queryInt(
  req: FastifyRequest,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const v = single(req, name);
  if (v === undefined || v === "") return undefined;
  if (!/^\d{1,9}$/.test(v)) throw new InputError("bad_input", name);
  const n = Number(v);
  if (n < min || n > max) throw new InputError("bad_input", name);
  return n;
}

export function queryBool(
  req: FastifyRequest,
  name: string,
): boolean | undefined {
  const v = single(req, name);
  if (v === undefined || v === "") return undefined;
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  throw new InputError("bad_input", name);
}

export function queryEnum<T extends string>(
  req: FastifyRequest,
  name: string,
  values: readonly T[],
): T | undefined {
  const v = single(req, name);
  if (v === undefined || v === "") return undefined;
  if (!(values as readonly string[]).includes(v))
    throw new InputError("bad_input", name);
  return v as T;
}

/** `before` (an id or a time) and `limit` (1 to 200). */
export function pageQuery(req: FastifyRequest): {
  before?: string;
  limit?: number;
} {
  const before = single(req, "before");
  if (before !== undefined && (before.length === 0 || before.length > 64))
    throw new InputError("bad_input", "before");
  const limit = queryInt(req, "limit", 1, PAGE_MAX);
  return {
    ...(before !== undefined ? { before } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

export function bodyOf(req: FastifyRequest): unknown {
  return req.body ?? {};
}
