// Sandboxes, remote view and internal access (Phase 7), for the owner only.
//
//   GET    /api/sandbox/config               { enabled, tools, screen, internalDomain, idleMinutes }
//   GET    /api/bots/{id}/sandbox            the bot's sandbox; 404 without a sandbox grant
//   POST   /api/bots/{id}/sandbox/view       starts it if needed: { status } or
//                                            { status: "ready", vncPassword }
//   GET    /api/bots/{id}/sandbox/screen     WebSocket upgrade: the screen relay
//   POST   /api/bots/{id}/sandbox/stop       { status }
//   DELETE /api/bots/{id}/sandbox/disk       204; stops it and deletes the claim
//   GET    /api/bots/{id}/internal-access        { hostnames }
//   PUT    /api/bots/{id}/internal-access        { hostnames: string[] } -> { hostnames }
//   POST   /api/bots/{id}/files              the file's bytes (application/
//                                            octet-stream, X-File-Name) -> 201
//                                            { id, name, size, path }; needs_shell
//                                            (409) unless the bot holds the shell,
//                                            files_unavailable (409) where no bot can
//
// The JSON routes pass the server's same-origin check (every POST, PUT and
// DELETE) and the owner check, as every Phase 3 route. The screen upgrade is
// not a Fastify route: Node hands an Upgrade request to the HTTP server's
// `upgrade` event, so the same two checks are made here, before upgrading,
// and refused with 403. Every answer carries Cache-Control: no-store, the
// VNC password's included.
//
// Frames are never read, stored or logged here; lane A's relay
// (sandbox/screen-relay.ts, through SandboxService.openScreen) pipes them.

import type { IncomingMessage } from "node:http";
import { STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";
import { errorType, getLogger } from "@brokk/telemetry";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { WebSocketServer, type WebSocket } from "ws";
import type { SessionReader } from "../../auth/same-origin.js";
import { ServiceError, type Services } from "../../services.js";
import { BOT_FILE_MAX_BYTES } from "../../sandbox/files.js";
import {
  bodyOf,
  created,
  idParam,
  noContent,
  ok,
  route,
  type RouteDeps,
} from "./common.js";

export function registerSandboxRoutes(
  app: FastifyInstance,
  deps: RouteDeps,
): void {
  const sandbox = deps.services.sandbox;

  // Attachments arrive as the file's own bytes (no form encoding), with the
  // name in X-File-Name (URI-encoded).
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: BOT_FILE_MAX_BYTES },
    (_req, body, done) => done(null, body),
  );

  route(app, deps, "POST", "/api/bots/:id/files", async (req) => {
    const header = req.headers["x-file-name"];
    let name: unknown;
    try {
      name =
        typeof header === "string" ? decodeURIComponent(header) : undefined;
    } catch {
      name = undefined;
    }
    const body = req.body;
    if (!Buffer.isBuffer(body)) throw new ServiceError("bad_input", "body");
    return created(await sandbox.attach(idParam(req), name, body));
  });

  route(app, deps, "GET", "/api/sandbox/config", async () =>
    ok(await Promise.resolve(sandbox.config())),
  );

  route(app, deps, "GET", "/api/bots/:id/sandbox", async (req) =>
    ok(await sandbox.get(idParam(req))),
  );

  route(app, deps, "POST", "/api/bots/:id/sandbox/view", async (req) =>
    ok(await sandbox.openView(idParam(req))),
  );

  route(app, deps, "POST", "/api/bots/:id/sandbox/stop", async (req) =>
    ok(await sandbox.stop(idParam(req))),
  );

  route(app, deps, "DELETE", "/api/bots/:id/sandbox/disk", async (req) => {
    await sandbox.deleteDisk(idParam(req));
    return noContent;
  });

  route(app, deps, "GET", "/api/bots/:id/internal-access", async (req) =>
    ok(await sandbox.getInternalAccess(idParam(req))),
  );

  route(app, deps, "PUT", "/api/bots/:id/internal-access", async (req) =>
    ok(await sandbox.putInternalAccess(idParam(req), bodyOf(req))),
  );
}

// ---------------------------------------------------------------- screen

export const SCREEN_ROUTE = "/api/bots/:id/sandbox/screen";
const SCREEN_PATH =
  /^\/api\/bots\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/sandbox\/screen$/i;
/** RFB input from the browser is small; a pasted text is the largest. */
const SCREEN_MAX_PAYLOAD = 1024 * 1024;

export interface ScreenDeps {
  publicOrigin: string;
  sessions: SessionReader;
  services: Pick<Services, "sandbox"> & Partial<Pick<Services, "owners">>;
}

export type ScreenDecision =
  { status: 101; botId: string } | { status: 403 | 404 | 405 | 409 | 500 };

/** The bot id of a screen address, or undefined. */
export function screenBotId(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const path = url.split("?")[0] ?? "";
  const m = SCREEN_PATH.exec(path);
  return m?.[1]?.toLowerCase();
}

/**
 * Decides an Upgrade request before upgrading: the path, the method, the
 * web UI's Origin, the owner's session, then the service's own check
 * (not_found 404; sandbox_disabled and conflict 409).
 */
export async function decideScreen(
  req: Pick<IncomingMessage, "url" | "method" | "headers">,
  deps: ScreenDeps,
): Promise<ScreenDecision> {
  const botId = screenBotId(req.url);
  if (!botId) return { status: 404 };
  if (req.method !== "GET") return { status: 405 };
  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin !== deps.publicOrigin)
    return { status: 403 };
  // The session check reads the cookie header only.
  const session = await deps.sessions.current({
    headers: req.headers,
  } as FastifyRequest);
  if (!session) return { status: 403 };
  try {
    // Phase 11: someone else's bot is not found.
    if (
      deps.services.owners &&
      (await deps.services.owners.of("bot", botId)) !== session.user.id
    )
      return { status: 404 };
    await deps.services.sandbox.checkScreen(botId);
  } catch (err) {
    if (err instanceof ServiceError) {
      if (err.status === 404) return { status: 404 };
      if (err.status === 409) return { status: 409 };
    }
    log.error("sandbox.screen_check_failed", { "error.type": errorType(err) });
    return { status: 500 };
  }
  return { status: 101, botId };
}

const log = getLogger("http");

function refuse(socket: Duplex, status: number): void {
  if (socket.writable) {
    socket.end(
      `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Error"}\r\n` +
        "Connection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n",
    );
  }
  socket.destroy();
}

/**
 * Hands the screen's Upgrade requests to the relay. Registered once, on the
 * Fastify instance's HTTP server. Any other Upgrade request is answered 404.
 */
export function registerScreenUpgrade(
  app: FastifyInstance,
  deps: ScreenDeps,
): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: SCREEN_MAX_PAYLOAD,
    // websockify and noVNC speak the "binary" subprotocol.
    handleProtocols: (protocols) =>
      protocols.has("binary") ? "binary" : false,
  });
  const open = new Set<WebSocket>();

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const started = performance.now();
    const done = (status: number) =>
      log.info("http.request", {
        "http.method": req.method ?? "GET",
        "http.route": SCREEN_ROUTE,
        "http.status_code": status,
        duration_ms: Math.round((performance.now() - started) * 1000) / 1000,
        outcome: status >= 500 ? "error" : "ok",
      });
    void decideScreen(req, deps)
      .then((decision) => {
        if (decision.status !== 101) {
          refuse(socket, decision.status);
          done(decision.status);
          return;
        }
        const botId = decision.botId;
        wss.handleUpgrade(req, socket, head, (ws) => {
          done(101);
          open.add(ws);
          void deps.services.sandbox
            .openScreen(botId, ws)
            .catch(() => {
              if (ws.readyState === ws.OPEN) ws.close(1011);
            })
            .finally(() => open.delete(ws));
        });
      })
      .catch((err: unknown) => {
        log.error("sandbox.screen_upgrade_failed", {
          "error.type": errorType(err),
        });
        refuse(socket, 500);
        done(500);
      });
  };

  app.server.on("upgrade", onUpgrade);
  app.addHook("onClose", async () => {
    app.server.off("upgrade", onUpgrade);
    // brokk-core stopping: the relay closes the sandbox side and clears the
    // view mark when the browser side closes.
    for (const ws of open) ws.close(1001);
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  return wss;
}
