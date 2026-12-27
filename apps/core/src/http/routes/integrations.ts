// Integration state, and signing in to an integration, as seen from
// brokk-core: LINE's QR login, and the user name and password (or API key)
// form of FreshRSS and the calendar server.
//
//   GET  /api/integrations                     each switched-on integration's state
//   POST /api/integrations/{name}/login        starts a login; body { replace },
//                                              plus { user, password } for a
//                                              "password" login
//   GET  /api/integrations/{name}/login        the login state
//   POST /api/integrations/{name}/login/cancel cancels it; for a "password"
//                                              login, signs out
//   GET  /api/integrations/caldav/collections the calendar server's calendars
//                                             and task lists (Phase 5); 503
//                                             unavailable when it cannot be reached
//
// Every signed-in user may use them, for their own sign-ins: the account is
// the session's user (Phase 11 step 4), never anything in the request. The
// POST routes also pass the same-origin check (the server's onRequest hook). Every answer carries Cache-Control: no-store:
// the login state holds the QR address or the PIN, which are passed on to
// the browser and nowhere else. They, and a typed user name and password,
// are never logged, put on a span or stored by brokk-core; only the login
// state's name is (`login.state`). The password goes to the integration,
// which keeps it on its own volume.

import {
  CALDAV_INTEGRATION,
  CREDENTIAL_MAX,
  IntegrationError,
  type ListCollectionsResult,
  type LoginCredentials,
} from "@brokk/integration-api";
import { errorType, getLogger } from "@brokk/telemetry";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Sessions } from "../../auth/session.js";
import type {
  IntegrationStatusView,
  Registry,
} from "../../integrations/registry.js";
import { SKILL_CAPABILITY, skills } from "../../skills/catalog.js";

export interface IntegrationRoutesDeps {
  sessions: Sessions;
  registry: Registry;
}

/** Login errors passed on as they are; everything else is "unavailable". */
const PASSED_ON = new Set(["already_logged_in", "login_in_progress"]);

export function registerIntegrationRoutes(
  app: FastifyInstance,
  deps: IntegrationRoutesDeps,
): void {
  const log = getLogger("integrations");

  /** The signed-in user's id (their account), or false after answering 401. */
  async function account(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<string | false> {
    const session = await deps.sessions.current(req);
    if (!session) {
      await reply
        .code(401)
        .header("cache-control", "no-store")
        .send({ error: "unauthorized" });
      return false;
    }
    return session.user.id;
  }

  function failed(reply: FastifyReply, err: unknown, integration: string) {
    reply.header("cache-control", "no-store");
    if (err instanceof IntegrationError && PASSED_ON.has(err.code)) {
      return reply.code(409).send({ error: err.code });
    }
    if (err instanceof IntegrationError && err.code === "not_found") {
      return reply.code(404).send({ error: "not_found" });
    }
    if (err instanceof IntegrationError && err.code === "bad_input") {
      return reply.code(400).send({
        error: "bad_input",
        ...(err.field ? { field: err.field } : {}),
      });
    }
    // brokk-line down, refusing the token, or failing: the browser only
    // needs to know it is not reachable now. A 401 from brokk-line must
    // not reach the browser as 401, which means "log in again" there.
    log.warn("integration.login_failed", {
      integration,
      "error.type": err instanceof IntegrationError ? err.code : errorType(err),
    });
    return reply.code(503).send({ error: "unavailable" });
  }

  app.get("/api/integrations", async (req, reply) => {
    const me = await account(req, reply);
    if (!me) return reply;
    const integrations: IntegrationStatusView[] = [
      ...(await deps.registry.status(me)),
      // Skills: nothing to connect; they run in a bot's sandbox.
      ...skills().map((s): IntegrationStatusView => ({
        name: s.name,
        title: s.title,
        description: s.description,
        kind: "skill",
        requiresSandbox: true,
        capabilities: [SKILL_CAPABILITY],
        login: "none",
        connection: "none",
        disconnectedSince: null,
        lastHeartbeatAt: null,
        service: "listening",
        periods: [],
      })),
    ];
    return reply.header("cache-control", "no-store").send({ integrations });
  });

  app.get("/api/integrations/caldav/collections", async (req, reply) => {
    const me = await account(req, reply);
    if (!me) return reply;
    reply.header("cache-control", "no-store");
    if (deps.registry.get(CALDAV_INTEGRATION) === undefined)
      return reply.code(404).send({ error: "not_found" });
    try {
      const out = await deps.registry.read<ListCollectionsResult>(
        CALDAV_INTEGRATION,
        me,
        "list_collections",
        {},
      );
      return reply.send(
        out.collections.map((c) => ({
          id: c.id,
          name: c.name,
          kind: c.kind,
          brokk: c.brokk,
          writable: c.writable,
        })),
      );
    } catch (err) {
      log.info("integration.read_failed", {
        integration: CALDAV_INTEGRATION,
        "read.name": "list_collections",
        "error.type":
          err instanceof IntegrationError ? err.code : errorType(err),
      });
      return reply.code(503).send({ error: "unavailable" });
    }
  });

  /** The integration named in the path, when it is switched on and has a login. */
  function withLogin(req: FastifyRequest): string | undefined {
    const name = (req.params as { name?: string }).name ?? "";
    if (deps.registry.get(name) === undefined) return undefined;
    const kind = deps.registry.loginKind(name);
    return kind === "qr" || kind === "password" ? name : undefined;
  }

  const notFound = (reply: FastifyReply) =>
    reply
      .code(404)
      .header("cache-control", "no-store")
      .send({ error: "not_found" });

  app.post("/api/integrations/:name/login", async (req, reply) => {
    const me = await account(req, reply);
    if (!me) return reply;
    const name = withLogin(req);
    if (!name) return notFound(reply);
    const body = (req.body ?? {}) as {
      replace?: unknown;
      user?: unknown;
      password?: unknown;
    };
    const bad = (field: string) =>
      reply
        .code(400)
        .header("cache-control", "no-store")
        .send({ error: "bad_input", field });
    if (body.replace !== undefined && typeof body.replace !== "boolean")
      return bad("replace");
    let credentials: LoginCredentials | undefined;
    if (deps.registry.loginKind(name) === "password") {
      // Passed on to the integration, which keeps them; never stored here,
      // never logged (only the field's name is, on a refusal).
      for (const field of ["user", "password"] as const) {
        const v = body[field];
        if (typeof v !== "string" || !v.trim() || v.length > CREDENTIAL_MAX)
          return bad(field);
      }
      credentials = {
        user: (body.user as string).trim(),
        password: body.password as string,
      };
    } else if (body.user !== undefined || body.password !== undefined) {
      return bad(body.user !== undefined ? "user" : "password");
    }
    try {
      const state = await deps.registry.startLogin(
        name,
        me,
        body.replace === true,
        credentials,
      );
      log.info("integration.login_started", {
        integration: name,
        "login.state": state.state,
      });
      return reply.code(202).header("cache-control", "no-store").send(state);
    } catch (err) {
      return failed(reply, err, name);
    }
  });

  app.get("/api/integrations/:name/login", async (req, reply) => {
    const me = await account(req, reply);
    if (!me) return reply;
    const name = withLogin(req);
    if (!name) return notFound(reply);
    try {
      const state = await deps.registry.getLogin(name, me);
      return reply.header("cache-control", "no-store").send(state);
    } catch (err) {
      return failed(reply, err, name);
    }
  });

  app.post("/api/integrations/:name/login/cancel", async (req, reply) => {
    const me = await account(req, reply);
    if (!me) return reply;
    const name = withLogin(req);
    if (!name) return notFound(reply);
    try {
      const state = await deps.registry.cancelLogin(name, me);
      log.info("integration.login_cancelled", {
        integration: name,
        "login.state": state.state,
      });
      return reply.header("cache-control", "no-store").send(state);
    } catch (err) {
      return failed(reply, err, name);
    }
  });
}
