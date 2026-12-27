// Confirmation requests. Confirm, dismiss and retry take the id only: any
// body is ignored, and the stored request is what is carried out.
//
//   GET  /api/requests                ?state&botId&kind&before&limit  card data list
//   GET  /api/requests/{id}           card data
//   POST /api/requests/{id}/confirm   card data; 409 not_proposed
//   POST /api/requests/{id}/dismiss   card data; 409 not_proposed
//   POST /api/requests/{id}/retry     card data; 409 not_failed

import type { FastifyInstance } from "fastify";
import type { RequestKind, RequestState } from "../../services.js";
import {
  idParam,
  ok,
  pageQuery,
  queryEnum,
  queryUuid,
  route,
  type RouteDeps,
  userOf,
} from "./common.js";

const STATES: readonly RequestState[] = [
  "proposed",
  "approved",
  "executing",
  "done",
  "failed",
  "dismissed",
  "expired",
];
const KINDS: readonly RequestKind[] = ["confirmation", "proposal"];

export function registerRequestRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const requests = deps.services.requests;

  route(app, deps, "GET", "/api/requests", async (req) =>
    ok(
      await requests.list({
        userId: userOf(req).id,
        ...pageQuery(req),
        state: queryEnum(req, "state", STATES),
        botId: queryUuid(req, "botId"),
        kind: queryEnum(req, "kind", KINDS),
      }),
    ),
  );

  route(app, deps, "GET", "/api/requests/:id", async (req) =>
    ok(await requests.get(idParam(req))),
  );

  for (const action of ["confirm", "dismiss", "retry"] as const) {
    route(app, deps, "POST", `/api/requests/:id/${action}`, async (req) =>
      ok(await requests[action](idParam(req))),
    );
  }
}
