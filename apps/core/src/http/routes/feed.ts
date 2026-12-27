// The feed.
//
//   GET    /api/feed        ?botId&before&limit  posts, newest first
//   DELETE /api/feed/{id}   204

import type { FastifyInstance } from "fastify";
import {
  idParam,
  noContent,
  ok,
  pageQuery,
  queryUuid,
  route,
  type RouteDeps,
  userOf,
} from "./common.js";

export function registerFeedRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const outputs = deps.services.outputs;

  route(app, deps, "GET", "/api/feed", async (req) =>
    ok(
      await outputs.feed({
        ...pageQuery(req),
        userId: userOf(req).id,
        botId: queryUuid(req, "botId"),
      }),
    ),
  );

  route(app, deps, "DELETE", "/api/feed/:id", async (req) => {
    await outputs.removeFeedPost(idParam(req));
    return noContent;
  });
}
