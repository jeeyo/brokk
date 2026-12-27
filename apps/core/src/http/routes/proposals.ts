// Calendar proposals (Phase 5 addendum, "Routes"). Approve, dismiss and
// retry take the id only: any body is ignored, and the stored proposal is
// what is carried out.
//
//   GET  /api/proposals               ?state&botId&before&limit  card data list, open ones first
//   GET  /api/proposals/{id}          card data
//   POST /api/proposals/{id}/approve  card data (state approved); 409 not_proposed
//   POST /api/proposals/{id}/dismiss  card data; 409 not_proposed
//   POST /api/proposals/{id}/retry    card data; 409 not_failed

import type { FastifyInstance } from "fastify";
import type { RequestState } from "../../services.js";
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

export function registerProposalRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const proposals = deps.services.proposals;

  route(app, deps, "GET", "/api/proposals", async (req) =>
    ok(
      await proposals.list({
        userId: userOf(req).id,
        ...pageQuery(req),
        state: queryEnum(req, "state", STATES),
        botId: queryUuid(req, "botId"),
      }),
    ),
  );

  route(app, deps, "GET", "/api/proposals/:id", async (req) =>
    ok(await proposals.get(idParam(req))),
  );

  for (const action of ["approve", "dismiss", "retry"] as const) {
    route(app, deps, "POST", `/api/proposals/:id/${action}`, async (req) =>
      ok(await proposals[action](idParam(req))),
    );
  }
}
