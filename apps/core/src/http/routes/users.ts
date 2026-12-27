// Phase 11: users, invites and the signed-in user.
//
//   GET    /api/me                      { userId, username, displayName, role }
//   PATCH  /api/me                      { displayName } -> the same
//   GET    /api/me/usage                their limits and use (step 3)
//
// Admin only (403 for a user):
//   GET    /api/users                   UserView[] (with bots and runs today)
//   PATCH  /api/users/{id}              { displayName?, status? }
//   DELETE /api/users/{id}              204; their bots (and sandboxes) first
//   GET    /api/users/{id}/internal-hosts   { hostnames } the internal hostnames
//   PUT    /api/users/{id}/internal-hosts   { hostnames } opened to the user's
//                                       bots (step 2); not for the admin,
//                                       whose bots may list any
//   GET    /api/users/{id}/usage        a user's limits and use (step 3)
//   PUT    /api/users/{id}/limits       { runsPerDay?, attachmentMb? }
//                                       -> the limits
//   GET    /api/limits/defaults         the limits a user without their own has
//   PUT    /api/limits/defaults         the same body -> the defaults
//   GET    /api/watch-timing            how often watches check each
//                                       integration, and in which hours
//   PUT    /api/watch-timing/{name}     { everyMinutes?, hours? } -> the same;
//                                       watches on the old value move along
//   GET    /api/invites                 the open invites
//   POST   /api/invites                 201 { id, url, expiresAt } (url once)
//   DELETE /api/invites/{id}            204
//
// Without a session (the invite page):
//   GET    /api/invites/{token}         { open: true, login } or 404
//   POST   /api/invites/{token}/accept  { username, displayName, password }
//                                       (password login): makes the user and
//                                       signs them in -> { returnTo: "/bots" }
//   POST   /api/invites/{token}/oidc    (identity provider login): keeps the
//                                       token in a short signed cookie and
//                                       answers { next: "/auth/login" }
//
// Passwords and tokens are never logged; the request log has the route
// pattern only.

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Sql } from "postgres";
import { setInviteCookie } from "../../auth/invite-cookie.js";
import type { Sessions, SessionUser } from "../../auth/session.js";
import { ServiceError } from "../../services.js";
import {
  acceptInvite,
  createInvite,
  deleteUser,
  DISPLAY_NAME_MAX,
  internalHostsOf,
  listUsers,
  openInvite,
  patchUser,
  pendingInvites,
  revokeInvite,
  setInternalHosts,
} from "../../users/store.js";
import { normalizeHostnames } from "../../sandbox/internal-access.js";
import {
  limitDefaults,
  setLimitDefaults,
  setLimits,
  usageOf,
} from "../../users/limits.js";
import { listWatchTiming, setWatchTiming } from "../../watches/timing.js";
import { sendError } from "./common.js";

export interface UserRoutesDeps {
  sql: Sql;
  sessions: Sessions;
  publicOrigin: string;
  sessionKey: Buffer;
  login: "password" | "oidc";
  /** Deletes one bot as the bots service does (its sandbox and claim first). */
  removeBot?: (botId: string) => Promise<void>;
  /** The internal domain (BROKK_INTERNAL_DOMAIN); without it, no internal allowlists. */
  internalDomain?: string | undefined;
  /**
   * Phase 11 step 4: signs a deleted user out of every integration (their
   * sign-ins and state at each service go). Failures are logged, not thrown.
   */
  signOutEverywhere?: (userId: string) => Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerUserRoutes(
  app: FastifyInstance,
  d: UserRoutesDeps,
): void {
  const json = (reply: FastifyReply) =>
    reply.header("cache-control", "no-store");

  async function who(
    req: FastifyRequest,
    reply: FastifyReply,
    admin = false,
  ): Promise<SessionUser | undefined> {
    const s = await d.sessions.current(req);
    if (!s) {
      json(reply).code(401).send({ error: "unauthorized" });
      return undefined;
    }
    if (admin && s.user.role !== "admin") {
      json(reply).code(403).send({ error: "forbidden" });
      return undefined;
    }
    return s.user;
  }

  const handle =
    (
      admin: boolean,
      fn: (
        user: SessionUser,
        req: FastifyRequest,
        reply: FastifyReply,
      ) => Promise<unknown>,
    ) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const user = await who(req, reply, admin);
      if (!user) return reply;
      try {
        const out = await fn(user, req, reply);
        if (reply.sent) return reply;
        if (out === undefined) return json(reply).code(204).send();
        return json(reply).send(out);
      } catch (err) {
        return sendError(reply, err);
      }
    };

  const idOf = (req: FastifyRequest) => {
    const id = (req.params as { id?: string }).id ?? "";
    if (!UUID.test(id)) throw new ServiceError("not_found");
    return id;
  };

  const me = async (user: SessionUser) => {
    const [r] = await d.sql<
      { id: string; username: string; display_name: string; role: string }[]
    >`select id, username, display_name, role from users where id = ${user.id}`;
    if (!r) throw new ServiceError("not_found");
    return {
      userId: r.id,
      username: r.username,
      displayName: r.display_name,
      role: r.role,
    };
  };

  app.get(
    "/api/me",
    handle(false, (u) => me(u)),
  );
  app.patch(
    "/api/me",
    handle(false, async (u, req) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(b))
        if (k !== "displayName") throw new ServiceError("bad_input", k);
      const n =
        typeof b["displayName"] === "string" ? b["displayName"].trim() : "";
      if (!n || n.length > DISPLAY_NAME_MAX)
        throw new ServiceError("bad_input", "displayName");
      await d.sql`update users set display_name = ${n} where id = ${u.id}`;
      return me(u);
    }),
  );

  app.get(
    "/api/me/usage",
    handle(false, (u) => usageOf(d.sql, u.id)),
  );
  app.get(
    "/api/users/:id/usage",
    handle(true, async (_u, req) => {
      const id = idOf(req);
      const found = await d.sql`select 1 from users where id = ${id}`;
      if (found.length === 0) throw new ServiceError("not_found");
      return usageOf(d.sql, id);
    }),
  );
  app.put(
    "/api/users/:id/limits",
    handle(true, (_u, req) => setLimits(d.sql, idOf(req), req.body)),
  );
  app.get(
    "/api/limits/defaults",
    handle(true, () => limitDefaults(d.sql)),
  );
  app.put(
    "/api/limits/defaults",
    handle(true, (_u, req) => setLimitDefaults(d.sql, req.body)),
  );
  app.get(
    "/api/watch-timing",
    handle(true, () => listWatchTiming(d.sql)),
  );
  app.put(
    "/api/watch-timing/:integration",
    handle(true, (_u, req) =>
      setWatchTiming(
        d.sql,
        (req.params as { integration: string }).integration,
        req.body,
      ),
    ),
  );

  app.get(
    "/api/users",
    handle(true, () => listUsers(d.sql)),
  );
  app.patch(
    "/api/users/:id",
    handle(true, async (u, req) => {
      await patchUser(d.sql, u, idOf(req), req.body);
      return (await listUsers(d.sql)).find((x) => x.id === idOf(req));
    }),
  );
  app.delete(
    "/api/users/:id",
    handle(true, async (u, req) => {
      const id = idOf(req);
      if (id === u.id) throw new ServiceError("forbidden");
      // Each bot as the bots service deletes one: its sandbox and claim go.
      const bots = await d.sql<{ id: string }[]>`
        select id from bots where user_id = ${id}`;
      for (const b of bots) await d.removeBot?.(b.id);
      await deleteUser(d.sql, u, id);
      // After the delete: their sign-ins at each service go too.
      await d.signOutEverywhere?.(id);
      return undefined;
    }),
  );

  const internalDomain = () => {
    if (!d.internalDomain) throw new ServiceError("sandbox_disabled");
    return d.internalDomain;
  };
  app.get(
    "/api/users/:id/internal-hosts",
    handle(true, async (_u, req) => {
      internalDomain();
      const hosts = await internalHostsOf(d.sql, idOf(req));
      if (hosts === null) throw new ServiceError("bad_input", "user");
      return { hostnames: hosts };
    }),
  );
  app.put(
    "/api/users/:id/internal-hosts",
    handle(true, async (_u, req) => {
      const b = (req.body ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(b))
        if (k !== "hostnames") throw new ServiceError("bad_input", k);
      const list = normalizeHostnames(b["hostnames"], internalDomain());
      if (!list) throw new ServiceError("bad_input", "hostnames");
      return { hostnames: await setInternalHosts(d.sql, idOf(req), list) };
    }),
  );

  app.get(
    "/api/invites",
    handle(true, () => pendingInvites(d.sql)),
  );
  app.post(
    "/api/invites",
    handle(true, async (u, _req, reply) => {
      const inv = await createInvite(d.sql, u.id);
      reply.code(201);
      return {
        id: inv.id,
        url: `${d.publicOrigin}/invite/${inv.token}`,
        expiresAt: inv.expiresAt,
      };
    }),
  );
  app.delete(
    "/api/invites/:id",
    handle(true, async (_u, req) => {
      await revokeInvite(d.sql, idOf(req));
      return undefined;
    }),
  );

  // ---------------------------------------------------------- no session

  const token = (req: FastifyRequest) =>
    (req.params as { token?: string }).token ?? "";

  app.get("/api/invites/:token", async (req, reply) => {
    // An invite id (a uuid) is the admin's route above.
    if (UUID.test(token(req))) return reply.callNotFound();
    const open = await openInvite(d.sql, token(req));
    if (!open) return json(reply).code(404).send({ error: "not_found" });
    return json(reply).send({ open: true, login: d.login });
  });

  app.post("/api/invites/:token/accept", async (req, reply) => {
    if (d.login !== "password")
      return json(reply).code(404).send({ error: "not_found" });
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const found = await acceptInvite(d.sql, token(req), {
        username: b["username"],
        displayName: b["displayName"],
        password: b["password"],
      });
      const username = String(b["username"]).trim().toLowerCase();
      await d.sessions.start(
        reply,
        `password:${username}`,
        found.displayName,
        found.user,
      );
      return json(reply).send({ returnTo: "/bots" });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/api/invites/:token/oidc", async (req, reply) => {
    if (d.login !== "oidc")
      return json(reply).code(404).send({ error: "not_found" });
    if (!(await openInvite(d.sql, token(req))))
      return json(reply).code(404).send({ error: "not_found" });
    setInviteCookie(reply, d.sessionKey, token(req));
    return json(reply).send({ next: "/auth/login?returnTo=%2Fbots" });
  });
}
