// Web Push (Phase 6).
//
//   GET    /api/push/key                 { publicKey }; 404 when push is off
//   GET    /api/push/subscriptions       [{ id, label, createdAt, lastSuccessAt, failing }]
//   POST   /api/push/subscriptions       { endpoint, keys: { p256dh, auth }, label? } -> 201 { id }
//   DELETE /api/push/subscriptions/{id}  204
//   POST   /api/push/test                { sent, gone, failed }
//
// The endpoint and keys go to the service and nowhere else: never to a log
// line, a span or an answer.

import type { FastifyInstance } from "fastify";
import { ServiceError } from "../../services.js";
import {
  bodyOf,
  created,
  idParam,
  noContent,
  ok,
  route,
  type RouteDeps,
  userOf,
} from "./common.js";

export function registerPushRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const push = deps.services.push;

  route(app, deps, "GET", "/api/push/key", async () => {
    const publicKey = push.publicKey();
    if (publicKey === null) throw new ServiceError("not_found");
    return ok({ publicKey });
  });

  route(app, deps, "GET", "/api/push/subscriptions", async (req) =>
    ok(await push.list(userOf(req).id)),
  );

  route(app, deps, "POST", "/api/push/subscriptions", async (req) =>
    created(await push.subscribe(bodyOf(req), userOf(req).id)),
  );

  route(app, deps, "DELETE", "/api/push/subscriptions/:id", async (req) => {
    await push.remove(idParam(req));
    return noContent;
  });

  route(app, deps, "POST", "/api/push/test", async (req) =>
    ok(await push.test(userOf(req).id)),
  );
}
