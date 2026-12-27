// Runs: the record, the queue, cancel, the event stream and "wrong" marks.
//
//   GET    /api/runs               ?botId&origin&status&before&limit  run summaries
//   GET    /api/runs/{id}          the record, plus traceUrl and logsUrl (Phase 8)
//   GET    /api/runs/{id}/events   server-sent events: status, text, tool, card, done
//   POST   /api/runs/{id}/cancel   queued runs, and any active owner run (Stop); 409 conflict otherwise
//   POST   /api/runs/{id}/wrong    { targetKind, targetId, note? } -> 201 the mark
//   DELETE /api/wrong/{id}         204
//   GET    /api/queue              { running, queued }
//
// The event stream carries reply text to the browser only. Each event's
// data is one JSON object (api-types.ts, RunEventMap); `done` carries the
// last status seen. A comment line every 15 seconds keeps idle proxies from
// closing it.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { RunEvent, RunOrigin, RunStatus } from "../../services.js";
import {
  bodyOf,
  created,
  idParam,
  noContent,
  ok,
  pageQuery,
  queryEnum,
  queryUuid,
  route,
  sendError,
  type RouteDeps,
  userOf,
  checkOwner,
} from "./common.js";

const ORIGINS: readonly RunOrigin[] = [
  "owner",
  "timer",
  "trigger",
  "handed_task",
  "watch",
];
const STATUSES: readonly RunStatus[] = [
  "queued",
  "waiting_sandbox",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
];

export const KEEPALIVE_MS = 15_000;

/** Phase 8: address templates holding `{traceId}`; undefined means no link. */
export interface RunLinkTemplates {
  trace?: string | undefined;
  logs?: string | undefined;
}

/** A template with every `{traceId}` replaced by the URL-encoded id, or null. */
export function runLink(
  template: string | undefined,
  traceId: string | null | undefined,
): string | null {
  if (!template || !traceId) return null;
  return template.replaceAll("{traceId}", encodeURIComponent(traceId));
}

/** One event in the text/event-stream format. */
export function sseFrame(
  event: RunEvent,
  lastStatus: RunStatus | null,
): string {
  const { type, ...rest } = event;
  const data = type === "done" ? { status: lastStatus } : rest;
  // JSON.stringify never yields a raw line break, so one data line holds it.
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function streamEvents(
  deps: RouteDeps,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<FastifyReply | undefined> {
  reply.header("cache-control", "no-store");
  const session = await deps.sessions.current(req);
  if (!session) return reply.code(401).send({ error: "unauthorized" });

  const abort = new AbortController();
  let iterator: AsyncIterator<RunEvent>;
  let first: IteratorResult<RunEvent>;
  try {
    // Phase 11: someone else's run is not found.
    await checkOwner(deps, "/api/runs/:id/events", req, session.user);
    const id = idParam(req);
    iterator = deps.services.runs
      .events(id, abort.signal)
      [Symbol.asyncIterator]();
    // The first event (the current status) is read before answering, so an
    // unknown run is still a JSON 404.
    first = await iterator.next();
  } catch (err) {
    abort.abort();
    return sendError(reply, err);
  }

  const res = reply.raw;
  reply.hijack();
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
    connection: "keep-alive",
  });

  const onClose = () => abort.abort();
  req.raw.on("close", onClose);
  const keepAlive = setInterval(() => {
    if (!res.writableEnded) res.write(": keep-alive\n\n");
  }, KEEPALIVE_MS);
  keepAlive.unref?.();

  let lastStatus: RunStatus | null = null;
  try {
    let next = first;
    while (!next.done && !abort.signal.aborted) {
      const event = next.value;
      if (event.type === "status") lastStatus = event.status;
      res.write(sseFrame(event, lastStatus));
      if (event.type === "done") break;
      next = await iterator.next();
    }
  } catch {
    // The stream ends; the browser reads the run again.
  } finally {
    clearInterval(keepAlive);
    req.raw.off("close", onClose);
    abort.abort();
    await iterator.return?.().catch(() => undefined);
    if (!res.writableEnded) res.end();
  }
}

export function registerRunRoutes(
  app: FastifyInstance,
  deps: RouteDeps & { runLinks?: RunLinkTemplates | undefined },
): void {
  const runs = deps.services.runs;
  const links = deps.runLinks ?? {};

  route(app, deps, "GET", "/api/runs", async (req) =>
    ok(
      await runs.list({
        userId: userOf(req).id,
        ...pageQuery(req),
        botId: queryUuid(req, "botId"),
        origin: queryEnum(req, "origin", ORIGINS),
        status: queryEnum(req, "status", STATUSES),
      }),
    ),
  );

  route(app, deps, "GET", "/api/runs/:id", async (req) => {
    const run = await runs.get(idParam(req));
    return ok({
      ...run,
      traceUrl: runLink(links.trace, run.traceId),
      logsUrl: runLink(links.logs, run.traceId),
    });
  });

  app.get("/api/runs/:id/events", (req, reply) =>
    streamEvents(deps, req, reply),
  );

  route(app, deps, "POST", "/api/runs/:id/cancel", async (req) =>
    ok(await runs.cancel(idParam(req))),
  );

  route(app, deps, "POST", "/api/runs/:id/wrong", async (req) =>
    created(await runs.markWrong(idParam(req), bodyOf(req))),
  );

  route(app, deps, "DELETE", "/api/wrong/:id", async (req) => {
    await runs.removeWrong(idParam(req));
    return noContent;
  });

  route(app, deps, "GET", "/api/queue", async (req) =>
    ok(await runs.queue(userOf(req).id)),
  );
}
