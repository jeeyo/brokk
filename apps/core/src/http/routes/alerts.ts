// Alerts.
//
//   GET    /api/alerts            ?botId&unread&before&limit  alerts, newest first
//   POST   /api/alerts/{id}/read  the alert
//   DELETE /api/alerts/{id}       204

import type { FastifyInstance } from "fastify";
import {
  idParam,
  noContent,
  ok,
  pageQuery,
  queryBool,
  queryUuid,
  route,
  type RouteDeps,
  userOf,
} from "./common.js";

export function registerAlertRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const outputs = deps.services.outputs;

  route(app, deps, "GET", "/api/alerts", async (req) =>
    ok(
      await outputs.alerts({
        userId: userOf(req).id,
        ...pageQuery(req),
        botId: queryUuid(req, "botId"),
        unread: queryBool(req, "unread"),
      }),
    ),
  );

  route(app, deps, "POST", "/api/alerts/:id/read", async (req) =>
    ok(await outputs.markAlertRead(idParam(req))),
  );

  route(app, deps, "DELETE", "/api/alerts/:id", async (req) => {
    await outputs.removeAlert(idParam(req));
    return noContent;
  });
}
