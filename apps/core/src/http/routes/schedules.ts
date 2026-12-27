// Timers and triggers, edited by the owner by hand (no confirmation card).
//
//   GET    /api/bots/{id}/timers      POST { label, schedule, instruction, enabled? } -> 201
//   PATCH  /api/timers/{id}           any of label, schedule, instruction, enabled
//   DELETE /api/timers/{id}           204
//   POST   /api/timers/{id}/resume
//   GET    /api/bots/{id}/triggers    POST { label, integration, filter, instruction, collectSeconds?, enabled? } -> 201
//   PATCH  /api/triggers/{id}, DELETE, POST /api/triggers/{id}/resume
//   GET    /api/bots/{id}/watches     POST { label, source, choices, instruction, ... } -> 201
//   PATCH  /api/watches/{id}, DELETE, POST /api/watches/{id}/resume

import type { FastifyInstance } from "fastify";
import {
  bodyOf,
  created,
  idParam,
  noContent,
  ok,
  route,
  type RouteDeps,
} from "./common.js";

export function registerScheduleRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const s = deps.services.schedules;

  route(app, deps, "GET", "/api/bots/:id/timers", async (req) =>
    ok(await s.listTimers(idParam(req))),
  );
  route(app, deps, "POST", "/api/bots/:id/timers", async (req) =>
    created(await s.createTimer(idParam(req), bodyOf(req))),
  );
  route(app, deps, "PATCH", "/api/timers/:id", async (req) =>
    ok(await s.updateTimer(idParam(req), bodyOf(req))),
  );
  route(app, deps, "DELETE", "/api/timers/:id", async (req) => {
    await s.removeTimer(idParam(req));
    return noContent;
  });
  route(app, deps, "POST", "/api/timers/:id/resume", async (req) =>
    ok(await s.resumeTimer(idParam(req))),
  );

  route(app, deps, "GET", "/api/bots/:id/triggers", async (req) =>
    ok(await s.listTriggers(idParam(req))),
  );
  route(app, deps, "POST", "/api/bots/:id/triggers", async (req) =>
    created(await s.createTrigger(idParam(req), bodyOf(req))),
  );
  route(app, deps, "PATCH", "/api/triggers/:id", async (req) =>
    ok(await s.updateTrigger(idParam(req), bodyOf(req))),
  );
  route(app, deps, "DELETE", "/api/triggers/:id", async (req) => {
    await s.removeTrigger(idParam(req));
    return noContent;
  });
  route(app, deps, "POST", "/api/triggers/:id/resume", async (req) =>
    ok(await s.resumeTrigger(idParam(req))),
  );

  // Phase 13
  route(app, deps, "GET", "/api/bots/:id/watches", async (req) =>
    ok(await s.listWatches(idParam(req))),
  );
  route(app, deps, "POST", "/api/bots/:id/watches", async (req) =>
    created(await s.createWatch(idParam(req), bodyOf(req))),
  );
  route(app, deps, "PATCH", "/api/watches/:id", async (req) =>
    ok(await s.updateWatch(idParam(req), bodyOf(req))),
  );
  route(app, deps, "DELETE", "/api/watches/:id", async (req) => {
    await s.removeWatch(idParam(req));
    return noContent;
  });
  route(app, deps, "POST", "/api/watches/:id/resume", async (req) =>
    ok(await s.resumeWatch(idParam(req))),
  );
}
