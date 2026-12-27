// Stored views (Phase 6).
//
//   GET    /api/views/{id}        the stored view, with its messages
//   GET    /api/bots/{id}/views   ?before&limit  summaries, newest first
//   DELETE /api/views/{id}        204

import type { FastifyInstance } from "fastify";
import {
  idParam,
  noContent,
  ok,
  pageQuery,
  route,
  type RouteDeps,
} from "./common.js";

export function registerViewRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const views = deps.services.views;

  route(app, deps, "GET", "/api/views/:id", async (req) =>
    ok(await views.get(idParam(req))),
  );

  route(app, deps, "GET", "/api/bots/:id/views", async (req) =>
    ok(await views.listForBot(idParam(req), pageQuery(req))),
  );

  route(app, deps, "DELETE", "/api/views/:id", async (req) => {
    await views.remove(idParam(req));
    return noContent;
  });
}
