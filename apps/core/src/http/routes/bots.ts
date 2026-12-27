// Bots, their instructions default and their integration grants.
//
//   GET    /api/bots                                  the bots
//   POST   /api/bots                                  { name, instructions } -> 201
//   GET    /api/bots/{id}                             the bot
//   PATCH  /api/bots/{id}                             any of name, instructions, settings, toolGrants, muted
//   DELETE /api/bots/{id}                             204
//   POST   /api/bots/{id}/instructions/apply-default  409 conflict with no offer
//   PUT    /api/bots/{id}/grants/{integration}        { capabilities }
//   DELETE /api/bots/{id}/grants/{integration}        204
//   GET    /api/bots/{id}/line-chats                  the LINE chats, and which it may send to
//   PUT    /api/bots/{id}/line-chats                  { chatIds, plainChatIds? }: the whole list it may send to

import type { FastifyInstance } from "fastify";
import {
  bodyOf,
  created,
  idParam,
  integrationParam,
  noContent,
  ok,
  route,
  type RouteDeps,
  userOf,
} from "./common.js";

export function registerBotRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const bots = deps.services.bots;

  route(app, deps, "GET", "/api/bots", async (req) =>
    ok(await bots.list(userOf(req).id)),
  );

  route(app, deps, "POST", "/api/bots", async (req) =>
    created(await bots.create(bodyOf(req), userOf(req).id)),
  );

  route(app, deps, "GET", "/api/bots/:id", async (req) =>
    ok(await bots.get(idParam(req))),
  );

  route(app, deps, "PATCH", "/api/bots/:id", async (req) =>
    ok(await bots.update(idParam(req), bodyOf(req))),
  );

  route(app, deps, "DELETE", "/api/bots/:id", async (req) => {
    await bots.remove(idParam(req));
    return noContent;
  });

  route(
    app,
    deps,
    "POST",
    "/api/bots/:id/instructions/apply-default",
    async (req) => ok(await bots.applyDefault(idParam(req))),
  );

  route(app, deps, "PUT", "/api/bots/:id/grants/:integration", async (req) =>
    ok(await bots.putGrant(idParam(req), integrationParam(req), bodyOf(req))),
  );

  route(
    app,
    deps,
    "DELETE",
    "/api/bots/:id/grants/:integration",
    async (req) => {
      await bots.removeGrant(idParam(req), integrationParam(req));
      return noContent;
    },
  );

  route(app, deps, "GET", "/api/bots/:id/line-chats", async (req) =>
    ok(await bots.lineChats(idParam(req))),
  );

  route(app, deps, "PUT", "/api/bots/:id/line-chats", async (req) =>
    ok(await bots.putLineChats(idParam(req), bodyOf(req))),
  );
}
