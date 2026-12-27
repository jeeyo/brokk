// Memory pages, for the owner (Phase 4 addendum, "Routes").
//
//   GET    /api/memory        ?botId&scope&q&before&limit  summaries; without
//                             botId shared pages only; with q search order
//   GET    /api/memory/{id}   the page with its source
//   PATCH  /api/memory/{id}   { title?, text?, links?, version } -> the page;
//                             409 conflict on a stale version, 409 conflict
//                             field title when the title is taken
//   DELETE /api/memory/{id}   204
//
// Owner only, no-store and the same-origin check on PATCH and DELETE come
// from route() and the server's onRequest hook. The body goes to the
// service unchecked; it checks every value and names the field.

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { MemoryUpdate } from "../../memory/types.js";
import {
  bodyOf,
  idParam,
  InputError,
  noContent,
  ok,
  pageQuery,
  queryEnum,
  queryUuid,
  route,
  type RouteDeps,
  userOf,
} from "./common.js";

const SCOPES = ["all", "private", "shared"] as const;
const Q_MAX = 200;

/** `q`, passed on as given; the service trims it and checks its length. */
function queryText(req: FastifyRequest): string | undefined {
  const v = ((req.query ?? {}) as Record<string, unknown>)["q"];
  if (v === undefined || v === "") return undefined;
  // A query string far over the limit is refused here, before the service.
  if (typeof v !== "string" || v.length > Q_MAX * 4)
    throw new InputError("bad_input", "q");
  return v;
}

export function registerMemoryRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const memory = deps.services.memory;

  route(app, deps, "GET", "/api/memory", async (req) => {
    const botId = queryUuid(req, "botId");
    const scope = queryEnum(req, "scope", SCOPES);
    const q = queryText(req);
    return ok(
      await memory.list({
        userId: userOf(req).id,
        ...pageQuery(req),
        ...(botId !== undefined ? { botId } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(q !== undefined ? { q } : {}),
      }),
    );
  });

  route(app, deps, "GET", "/api/memory/:id", async (req) =>
    ok(await memory.get(idParam(req))),
  );

  route(app, deps, "PATCH", "/api/memory/:id", async (req) =>
    ok(await memory.update(idParam(req), bodyOf(req) as MemoryUpdate)),
  );

  route(app, deps, "DELETE", "/api/memory/:id", async (req) => {
    await memory.remove(idParam(req));
    return noContent;
  });
}
