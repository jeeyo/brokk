// brokk-core's HTTP server: route registration, the same-origin check, and a
// span, a log line and metrics per request. Neither request nor response
// bodies are logged or put on spans; only the allowed field names are used.
//
// Routes in Phase 1:
//   GET  /healthz        200 when the process is up and the database answers
//   GET  /auth/login     to the login service, or to /login (password)
//   POST /auth/login     password login (BROKK_LOGIN=password)
//   GET  /auth/callback  completes login (owner only)
//   POST /auth/logout    ends the session
//   GET  /api/me         the owner's display name (from the session row;
//                        the subject if the login service gave none), or 401
//   GET  /*              the built web UI; page requests with no session go
//                        to /auth/login
//
// Routes in Phase 2 (routes/integrations.ts):
//   GET  /api/integrations, and LINE's login start, state and cancel
//
// Routes in Phase 3, registered only when `services` is given (feature
// `runs` on): bots, schedules, conversations, feed, alerts, runs and
// requests, one file each under routes/. Their bodies are in api-types.ts.
// Phase 6 adds views and push (routes/views.ts, routes/push.ts), and
// serves /sw.js with `Service-Worker-Allowed: /`. Phase 7 adds sandboxes and
// internal access (routes/sandbox.ts) and the screen's WebSocket upgrade, which
// is handled on the HTTP server's `upgrade` event with the same Origin and
// session checks.

import { registerUserRoutes, type UserRoutesDeps } from "./routes/users.js";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, {
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import {
  SpanKind,
  SpanStatusCode,
  context,
  extractTraceContext,
  getLogger,
  getTracer,
  trace,
  type Span,
} from "@brokk/telemetry";
import { sameOriginHook } from "../auth/same-origin.js";
import type { Sessions } from "../auth/session.js";
import { Registry } from "../integrations/registry.js";
import type { CoreInstruments } from "../observe/instruments.js";
import type { Services } from "../services.js";
import { registerAlertRoutes } from "./routes/alerts.js";
import { registerBotRoutes } from "./routes/bots.js";
import { registerConversationRoutes } from "./routes/conversations.js";
import { registerFeedRoutes } from "./routes/feed.js";
import { registerIntegrationRoutes } from "./routes/integrations.js";
import { registerMemoryRoutes } from "./routes/memory.js";
import { registerProposalRoutes } from "./routes/proposals.js";
import { registerRegistryRoutes } from "./routes/registry.js";
import { registerRequestRoutes } from "./routes/requests.js";
import { registerRunRoutes, type RunLinkTemplates } from "./routes/runs.js";
import {
  registerTestClockRoutes,
  type TestClockDeps,
} from "./routes/test-clock.js";
import {
  registerSandboxRoutes,
  registerScreenUpgrade,
} from "./routes/sandbox.js";
import { registerPushRoutes } from "./routes/push.js";
import { registerScheduleRoutes } from "./routes/schedules.js";
import { registerViewRoutes } from "./routes/views.js";

export interface LoginRoutes {
  register(app: FastifyInstance): void;
}

export interface ServerDeps {
  publicOrigin: string;
  sessions: Sessions;
  login: LoginRoutes;
  /** True when the database answers. */
  checkDatabase: () => Promise<boolean>;
  instruments?: CoreInstruments;
  /** Directory holding the built web UI. */
  webDist?: string;
  /** The switched-on integrations. Default: none. */
  registry?: Registry;
  /** Phase 3 services; the Phase 3 routes exist only when given. */
  services?: Services;
  /** Phase 8: the run page's trace and log address templates. */
  runLinks?: RunLinkTemplates;
  /** Phase 11: users and invites (without it, /api/me from the session only). */
  users?: Omit<UserRoutesDeps, "sessions">;
  /** Browser tests only (BROKK_TEST_CLOCK=on): the clock control route. */
  testClock?: Omit<TestClockDeps, "sessions">;
}

/** Registers every Phase 3 route file. */
export function registerPhase3Routes(
  app: FastifyInstance,
  sessions: Sessions,
  services: Services,
  runLinks?: RunLinkTemplates,
): void {
  const deps = { sessions, services };
  registerBotRoutes(app, deps);
  registerScheduleRoutes(app, deps);
  registerConversationRoutes(app, deps);
  registerFeedRoutes(app, deps);
  registerAlertRoutes(app, deps);
  registerRunRoutes(app, { ...deps, runLinks });
  registerRequestRoutes(app, deps);
  registerMemoryRoutes(app, deps);
  registerProposalRoutes(app, deps);
  registerViewRoutes(app, deps);
  registerPushRoutes(app, deps);
  registerSandboxRoutes(app, deps);
  if (services.registry) registerRegistryRoutes(app, deps, services.registry);
}

/** A registry with no integration, for a brokk-core with every feature off. */
export function emptyRegistry(): Registry {
  return new Registry({
    integrations: [],
    heartbeats: {
      between: async () => [],
      latestAtOrBefore: async () => undefined,
      latestPerAccount: async () => new Map(),
    },
  });
}

export const defaultWebDist = fileURLToPath(
  new URL("../../../web/dist/", import.meta.url),
);

/** The web app's install manifest (apps/web/public/manifest.json). */
export const MANIFEST_PATH = "/manifest.json";

const contentTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

interface RequestTiming {
  span: Span;
  startMs: number;
  route: string;
}

const UNMATCHED_ROUTE = "/*";

function routeOf(req: FastifyRequest): string {
  return req.routeOptions.url ?? UNMATCHED_ROUTE;
}

export function buildServer(deps: ServerDeps): FastifyInstance {
  const app = Fastify({
    // Fastify's own logger would log URLs and errors with free text; the
    // request log line below is the only one, with allowed fields only.
    logger: false,
  });

  const tracer = getTracer("brokk-core.http");
  const log = getLogger("http");
  const timings = new WeakMap<FastifyRequest, RequestTiming>();
  const webDist = resolve(
    deps.webDist ?? process.env["BROKK_WEB_DIST"] ?? defaultWebDist,
  );

  app.addHook("onRequest", (req, _reply, done) => {
    const route = routeOf(req);
    const parent = extractTraceContext(req.headers);
    const span = tracer.startSpan(
      `${req.method} ${route}`,
      {
        kind: SpanKind.SERVER,
        attributes: { "http.method": req.method, "http.route": route },
      },
      parent,
    );
    timings.set(req, { span, startMs: performance.now(), route });
    context.with(trace.setSpan(parent, span), done);
  });

  app.addHook("onResponse", (req, reply, done) => {
    const timing = timings.get(req);
    if (timing) {
      const durationMs =
        Math.round((performance.now() - timing.startMs) * 1000) / 1000;
      const statusCode = reply.statusCode;
      const outcome = statusCode >= 500 ? "error" : "ok";
      timing.span.setAttributes({
        "http.status_code": statusCode,
        duration_ms: durationMs,
        outcome,
      });
      if (statusCode >= 500)
        timing.span.setStatus({ code: SpanStatusCode.ERROR });
      context.with(trace.setSpan(context.active(), timing.span), () => {
        log.info("http.request", {
          "http.method": req.method,
          "http.route": timing.route,
          "http.status_code": statusCode,
          duration_ms: durationMs,
          outcome,
        });
      });
      timing.span.end();
      deps.instruments?.recordRequest({
        method: req.method,
        route: timing.route,
        statusCode,
        durationMs,
      });
    }
    done();
  });

  app.setErrorHandler(
    (err: { statusCode?: number; name?: string }, _req, reply) => {
      const status =
        typeof err.statusCode === "number" && err.statusCode >= 400
          ? err.statusCode
          : 500;
      log.error("http.error", {
        "error.type": err.name ?? "Error",
        "http.status_code": status,
      });
      void reply
        .code(status)
        .send({ error: status >= 500 ? "internal" : "bad_request" });
    },
  );

  app.addHook("onRequest", sameOriginHook(deps.publicOrigin, deps.sessions));

  app.get("/healthz", async (_req, reply) => {
    const ok = await deps.checkDatabase().catch(() => false);
    return reply.code(ok ? 200 : 503).send({ ok });
  });

  deps.login.register(app);

  if (deps.users) {
    // Phase 11: /api/me from the users table, users, invites.
    const registry = deps.registry;
    registerUserRoutes(app, {
      ...deps.users,
      sessions: deps.sessions,
      ...(registry
        ? { signOutEverywhere: (id: string) => registry.signOutEverywhere(id) }
        : {}),
    });
  } else {
    app.get("/api/me", async (req, reply) => {
      const session = await deps.sessions.current(req);
      if (!session) return reply.code(401).send({ error: "unauthorized" });
      return reply.header("cache-control", "no-store").send({
        displayName: session.displayName ?? session.subject,
        role: session.user.role,
        userId: session.user.id,
      });
    });
  }

  registerIntegrationRoutes(app, {
    sessions: deps.sessions,
    registry: deps.registry ?? emptyRegistry(),
  });

  if (deps.testClock)
    registerTestClockRoutes(app, {
      sessions: deps.sessions,
      ...deps.testClock,
    });

  if (deps.services) {
    registerPhase3Routes(app, deps.sessions, deps.services, deps.runLinks);
    registerScreenUpgrade(app, {
      publicOrigin: deps.publicOrigin,
      sessions: deps.sessions,
      services: deps.services,
    });
  }

  app.setNotFoundHandler(async (req, reply) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return reply.code(404).send({ error: "not_found" });
    }
    return serveWeb(req, reply, webDist, deps.sessions);
  });

  return app;
}

async function fileAt(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function serveWeb(
  req: FastifyRequest,
  reply: FastifyReply,
  webDist: string,
  sessions: Sessions,
): Promise<FastifyReply> {
  let pathname: string;
  try {
    pathname = decodeURIComponent(
      new URL(req.url, "http://localhost").pathname,
    );
  } catch {
    return reply.code(400).send({ error: "bad_request" });
  }
  if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
    return reply.code(404).send({ error: "not_found" });
  }

  // A file of the built UI (scripts, styles, images). Never index.html here:
  // pages go through the session check below.
  if (
    pathname !== "/" &&
    pathname !== "/index.html" &&
    !pathname.includes("\0")
  ) {
    const candidate = resolve(webDist, `.${pathname}`);
    if (candidate.startsWith(webDist + sep) && (await fileAt(candidate))) {
      // The install manifest is JSON with its own type.
      const type =
        pathname === MANIFEST_PATH
          ? "application/manifest+json"
          : (contentTypes[extname(candidate).toLowerCase()] ??
            "application/octet-stream");
      const immutable = pathname.startsWith("/assets/");
      // Phase 6: the service worker may control every page.
      if (pathname === "/sw.js") reply.header("service-worker-allowed", "/");
      return reply
        .header("content-type", type)
        .header(
          "cache-control",
          immutable ? "public, max-age=31536000, immutable" : "no-cache",
        )
        .header("x-content-type-options", "nosniff")
        .send(createReadStream(candidate));
    }
    // A missing file with an extension is a 404, not a page.
    if (extname(pathname) !== "")
      return reply.code(404).send({ error: "not_found" });
  }

  // A page. With no session, the browser goes to log in. The password login
  // page (/login, BROKK_LOGIN=password) is the one page served without one;
  // the UI's code holds no data, and every API call needs a session.
  const session = await sessions.current(req);
  // Phase 11: an invite's page is for someone with no account yet.
  if (!session && pathname !== "/login" && !pathname.startsWith("/invite/")) {
    // Keep the page asked for, so login returns there (checked again by
    // safeReturnTo when login starts and when it ends).
    const asked = req.url.length <= 512 ? req.url : "/";
    return reply.redirect(
      `/auth/login?returnTo=${encodeURIComponent(asked)}`,
      302,
    );
  }

  const index = resolve(webDist, "index.html");
  if (!(await fileAt(index))) {
    return reply
      .code(503)
      .type("text/plain")
      .send("The web UI has not been built.");
  }
  return reply
    .header("content-type", contentTypes[".html"])
    .header("cache-control", "no-store")
    .header("x-content-type-options", "nosniff")
    .send(createReadStream(index));
}
