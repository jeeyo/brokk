// Phase 11 step 5: the registry of published bots.
//
// Every signed-in user:
//   GET    /api/registry                          listed bots (?all=true: the admin's view, with unpublished and removed)
//   GET    /api/registry/bots/{id}                one, with its versions
//   GET    /api/registry/chats?integration=x      the user's recent chats of x, to fill a trigger's chats
//   POST   /api/registry/versions/{id}/install    { grants, chats?, watchChats? } -> 201 { bot, leftOut }
//
// A bot's owner (the bot's `:id` is checked as for every bot route):
//   GET    /api/bots/{id}/publish                 what publishing would share
//   POST   /api/bots/{id}/publish                 { name?, description?, notes? } -> the registry bot
//   GET    /api/bots/{id}/update                  the update screen: notes, current parts, changes, new needs
//   POST   /api/bots/{id}/update                  { version, grants, chats?, watchChats? } -> { bot, leftOut }; whole or nothing
//   POST   /api/bots/{id}/update/dismiss          { version } -> 204
//
// The publisher or the admin (403 for anyone else):
//   PATCH  /api/registry/versions/{id}            { deprecated }
//   POST   /api/registry/bots/{id}/unpublish      204
//
// The admin only:
//   DELETE /api/registry/bots/{id}                204: removed from the list
//   DELETE /api/registry/versions/{id}            204

import type { FastifyInstance } from "fastify";
import type { RegistryService, Viewer } from "../../bot-registry/types.js";
import type { SessionUser } from "../../auth/session.js";
import {
  bodyOf,
  created,
  idParam,
  InputError,
  noContent,
  ok,
  queryBool,
  route,
  type RouteDeps,
  userOf,
} from "./common.js";

const INTEGRATION = /^[a-z][a-z0-9_-]{0,39}$/;

function viewer(u: SessionUser): Viewer {
  return { id: u.id, role: u.role === "admin" ? "admin" : "user" };
}

export function registerRegistryRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
  registry: RegistryService,
): void {
  route(app, deps, "GET", "/api/registry", async (req) =>
    ok(
      await registry.list(viewer(userOf(req)), queryBool(req, "all") ?? false),
    ),
  );

  route(app, deps, "GET", "/api/registry/bots/:id", async (req) =>
    ok(await registry.get(viewer(userOf(req)), idParam(req))),
  );

  route(app, deps, "GET", "/api/registry/chats", async (req) => {
    const integration = (req.query as Record<string, unknown>)["integration"];
    if (typeof integration !== "string" || !INTEGRATION.test(integration))
      throw new InputError("bad_input", "integration");
    return ok(await registry.chats(userOf(req).id, integration));
  });

  route(app, deps, "POST", "/api/registry/versions/:id/install", async (req) =>
    created(
      await registry.install(viewer(userOf(req)), idParam(req), bodyOf(req)),
    ),
  );

  route(app, deps, "GET", "/api/bots/:id/publish", async (req) =>
    ok(await registry.publishPreview(idParam(req))),
  );

  route(app, deps, "POST", "/api/bots/:id/publish", async (req) =>
    ok(await registry.publish(viewer(userOf(req)), idParam(req), bodyOf(req))),
  );

  route(app, deps, "GET", "/api/bots/:id/update", async (req) =>
    ok(await registry.updatePreview(idParam(req))),
  );

  route(app, deps, "POST", "/api/bots/:id/update", async (req) =>
    ok(await registry.update(idParam(req), bodyOf(req))),
  );

  route(app, deps, "POST", "/api/bots/:id/update/dismiss", async (req) => {
    await registry.dismissUpdate(idParam(req), bodyOf(req));
    return noContent;
  });

  route(app, deps, "PATCH", "/api/registry/versions/:id", async (req) =>
    ok(
      await registry.setDeprecated(
        viewer(userOf(req)),
        idParam(req),
        bodyOf(req),
      ),
    ),
  );

  route(app, deps, "POST", "/api/registry/bots/:id/unpublish", async (req) => {
    await registry.unpublish(viewer(userOf(req)), idParam(req));
    return noContent;
  });

  route(app, deps, "DELETE", "/api/registry/bots/:id", async (req) => {
    await registry.removeBot(viewer(userOf(req)), idParam(req));
    return noContent;
  });

  route(app, deps, "DELETE", "/api/registry/versions/:id", async (req) => {
    await registry.removeVersion(viewer(userOf(req)), idParam(req));
    return noContent;
  });
}
