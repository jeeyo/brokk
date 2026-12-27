// Owner conversations.
//
//   GET    /api/bots/{id}/conversations   conversations (Phase 9: the one)
//   POST   /api/bots/{id}/conversations   {} -> 200 the bot's one conversation
//   GET    /api/conversations/{id}        ?beforeSeq&limit  { conversation, turns, cards, activeRun, hasOlder }
//                                          (activeRun: { runId, status, elapsedMs })
//   PATCH  /api/conversations/{id}        { title }
//   DELETE /api/conversations/{id}        204
//   POST   /api/conversations/{id}/turns  { text } -> 202 { turnId, runId, steered }; 409 busy
//                                          (steered: given to the run that goes on; busy: that run is being stopped)
//   POST   /api/conversations/{id}/fresh  {} -> 200 (Phase 9: start fresh); 409 busy
//   POST   /api/conversations/{id}/read   {} -> 204 (Phase 9: every turn seen)
//
// The turn's text goes to the service and nowhere else: not to a log line,
// not to a span.

import type { FastifyInstance } from "fastify";
import type { ApiActiveRun, ApiConversationPage } from "../api-types.js";
import type { ConversationView, RunService } from "../../services.js";
import { elapsedSince } from "../../runs/sql.js";
import {
  accepted,
  bodyOf,
  idParam,
  noContent,
  ok,
  pageQuery,
  queryInt,
  route,
  type RouteDeps,
} from "./common.js";

export const TURNS_DEFAULT = 100;
export const TURNS_MAX = 200;

/** The conversation's queued or running owner run, found among the bot's. */
async function activeRunOf(
  runs: RunService,
  view: ConversationView,
): Promise<ApiActiveRun | null> {
  if (view.conversation.waiting <= 0) return null;
  for (const status of ["running", "queued", "waiting_sandbox"] as const) {
    const list = await runs.list({
      botId: view.conversation.botId,
      origin: "owner",
      status,
      limit: 200,
    });
    const run = list.find((r) => r.conversationId === view.conversation.id);
    if (run)
      return {
        runId: run.id,
        status: run.status,
        elapsedMs: elapsedSince(run.queuedAt),
      };
  }
  return null;
}

export function registerConversationRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const conversations = deps.services.conversations;

  route(app, deps, "GET", "/api/bots/:id/conversations", async (req) =>
    ok(await conversations.list(idParam(req), pageQuery(req))),
  );

  route(app, deps, "POST", "/api/bots/:id/conversations", async (req) =>
    ok(await conversations.create(idParam(req))),
  );

  route(app, deps, "GET", "/api/conversations/:id", async (req) => {
    const id = idParam(req);
    const beforeSeq = queryInt(req, "beforeSeq", 1, 2 ** 31 - 1);
    const limit = queryInt(req, "limit", 1, TURNS_MAX) ?? TURNS_DEFAULT;
    const view = await conversations.get(id, { beforeSeq, limit });
    const first = view.turns[0];
    const page: ApiConversationPage = {
      ...view,
      // Only the newest page follows a run; an older page is history.
      activeRun:
        beforeSeq === undefined
          ? await activeRunOf(deps.services.runs, view)
          : null,
      hasOlder: first !== undefined && first.seq > 1,
    };
    return ok(page);
  });

  route(app, deps, "PATCH", "/api/conversations/:id", async (req) =>
    ok(await conversations.rename(idParam(req), bodyOf(req))),
  );

  route(app, deps, "DELETE", "/api/conversations/:id", async (req) => {
    await conversations.remove(idParam(req));
    return noContent;
  });

  route(app, deps, "POST", "/api/conversations/:id/turns", async (req) =>
    accepted(await conversations.addTurn(idParam(req), bodyOf(req))),
  );

  route(app, deps, "POST", "/api/conversations/:id/fresh", async (req) =>
    ok(await conversations.startFresh(idParam(req))),
  );

  route(app, deps, "POST", "/api/conversations/:id/read", async (req) => {
    await conversations.markRead(idParam(req));
    return noContent;
  });
}
