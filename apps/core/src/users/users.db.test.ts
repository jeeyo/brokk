// Phase 11 step 1 against a real PostgreSQL 17: two users through the real
// server and services. The admin invites a second user; each has their own
// bots (the same name is fine), and neither sees, changes or lists the
// other's: someone else's id answers 404, as one that does not exist.
// Step 4: each user's integration events (their own account) reach only
// their own bots, and go when the user is deleted.
// Skipped when BROKK_TEST_DATABASE_URL is not set.

import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { LINE_DECLARATION } from "@brokk/integration-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { OidcLogin } from "../auth/oidc.js";
import { SESSION_COOKIE, Sessions, sign } from "../auth/session.js";
import { DbSessionStore } from "../auth/session-store.js";
import { RUNS_DEFAULTS } from "../config.js";
import { buildServer } from "../http/server.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { FreshrssQueries } from "../integrations/freshrss-queries.js";
import { LineQueries } from "../integrations/line-queries.js";
import { chatNames } from "../requests/store.js";
import { triggerTick } from "../schedules/triggers.js";
import { noRunInstruments } from "../observe/instruments.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { createSandboxService } from "../sandbox/service.js";
import { insertRun, queueOwnerRun, takeNext } from "../runs/queue.js";
import { testConfig } from "../test-support.js";
import { setWatchAccess, type WatchAccess } from "../watches/access.js";
import { FIRST_ADMIN_ID } from "./store.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const origin = testConfig.publicOrigin;
const HOME = "home.example.test";

describe.skipIf(!adminUrl)("two users on PostgreSQL 17", () => {
  const database = `brokk_coretest_users_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let app: FastifyInstance;
  let store: DbSessionStore;
  let adminCookie: string;
  let beeCookie: string;
  let beeId: string;
  let beeBotId: string;
  let ownerBotId: string;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 4 });
    store = new DbSessionStore(core.db);
    const sessions = new Sessions(testConfig.sessionKey, store);
    const services = createServices({
      sql: core.sql,
      config: {
        ...RUNS_DEFAULTS,
        harnessUrl: "",
        harnessPassword: "",
        workspaceUrl: "",
        workspaceToken: "",
        toolServerUrl: "",
        timeZone: "Asia/Bangkok",
      },
      heartbeats: dbHeartbeatReader(core.sql),
      grants: dbGrantReader(core.sql),
      line: undefined,
      integrations: () => [],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
      // Only the internal access list is used: its save checks the internal domain.
      sandboxService: createSandboxService({
        sql: core.sql,
        manager: {} as never,
        config: { internalDomain: HOME } as never,
      }),
    });
    app = buildServer({
      publicOrigin: origin,
      sessions,
      login: new OidcLogin({ config: testConfig, sessions }),
      checkDatabase: async () => true,
      webDist: "/nonexistent-web-dist",
      services,
      users: {
        sql: core.sql,
        publicOrigin: origin,
        sessionKey: testConfig.sessionKey,
        login: "password",
        removeBot: (id) => services.bots.remove(id),
        internalDomain: HOME,
      },
    });
    const now = new Date();
    const row = await store.create(
      "password:owner",
      "Owner",
      now,
      new Date(now.getTime() + 3_600_000),
    );
    adminCookie = `${SESSION_COOKIE}=${row.id}.${sign(testConfig.sessionKey, row.id)}`;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  const call = (
    cookie: string,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    body?: unknown,
  ) =>
    app.inject({
      method,
      url,
      headers: {
        cookie,
        origin,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });

  it("lets the admin invite a user once, and signs them in", async () => {
    const made = await call(adminCookie, "POST", "/api/invites");
    expect(made.statusCode).toBe(201);
    const token = new URL(made.json<{ url: string }>().url).pathname.split(
      "/",
    )[2] as string;
    const open = await app.inject({ url: `/api/invites/${token}` });
    expect(open.json()).toEqual({ open: true, login: "password" });

    const accept = (username: string) =>
      app.inject({
        method: "POST",
        url: `/api/invites/${token}/accept`,
        headers: { origin, "content-type": "application/json" },
        payload: JSON.stringify({
          username,
          displayName: "Bee",
          password: "a long enough password",
        }),
      });
    // A taken user name leaves the invite open.
    expect((await accept("owner")).statusCode).toBe(409);
    const ok = await accept("bee");
    expect(ok.statusCode).toBe(200);
    const set = String(ok.headers["set-cookie"] ?? "");
    beeCookie = set.split(";")[0] as string;
    expect(beeCookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    // One use only.
    expect((await accept("bee2")).statusCode).toBe(404);

    const me = await call(beeCookie, "GET", "/api/me");
    expect(me.json()).toMatchObject({
      username: "bee",
      displayName: "Bee",
      role: "user",
    });
    beeId = me.json<{ userId: string }>().userId;
    expect(beeId).not.toBe(FIRST_ADMIN_ID);
  });

  it("keeps each user's bots, lists and pages to themselves", async () => {
    const mk = async (cookie: string) => {
      const r = await call(cookie, "POST", "/api/bots", {
        name: "helper",
        instructions: "Be brief.",
      });
      expect(r.statusCode).toBe(201);
      return r.json<{ id: string }>().id;
    };
    // The same name for two users' bots.
    const ownerBot = await mk(adminCookie);
    const beeBot = await mk(beeCookie);
    ownerBotId = ownerBot;
    beeBotId = beeBot;

    const names = async (cookie: string) =>
      (await call(cookie, "GET", "/api/bots"))
        .json<{ id: string }[]>()
        .map((b) => b.id);
    expect(await names(adminCookie)).toEqual([ownerBot]);
    expect(await names(beeCookie)).toEqual([beeBot]);

    // Someone else's id is not found, for reading and for changing.
    for (const [method, url, body] of [
      ["GET", `/api/bots/${ownerBot}`, undefined],
      ["PATCH", `/api/bots/${ownerBot}`, { instructions: "mine now" }],
      ["DELETE", `/api/bots/${ownerBot}`, undefined],
      ["GET", `/api/bots/${ownerBot}/conversations`, undefined],
    ] as const) {
      const r = await call(beeCookie, method, url, body);
      expect(r.statusCode, `${method} ${url}`).toBe(404);
    }
    expect(
      (await call(adminCookie, "GET", `/api/bots/${ownerBot}`)).statusCode,
    ).toBe(200);

    // Lists filtered by another user's bot come back empty or refused.
    await insertRun(core.sql, {
      botId: ownerBot,
      origin: "owner",
      instruction: "x",
    });
    expect(
      (await call(beeCookie, "GET", `/api/runs?botId=${ownerBot}`)).json(),
    ).toEqual([]);
    expect(
      (await call(adminCookie, "GET", `/api/runs?botId=${ownerBot}`)).json<
        unknown[]
      >(),
    ).toHaveLength(1);
    expect(
      (await call(beeCookie, "GET", `/api/memory?botId=${ownerBot}`))
        .statusCode,
    ).toBe(400);

    // Shared memory is per user: the same title for each, seen by its own.
    for (const writer of [ownerBot, beeBot])
      await core.sql`insert into memory_pages (scope, writer_bot_id, title, body, written_by)
        values ('shared', ${writer}, 'Plans', ${writer}, 'owner')`;
    const shared = async (cookie: string) =>
      (await call(cookie, "GET", "/api/memory?scope=shared"))
        .json<{ id: string; botId: string | null }[]>()
        .map((p) => p.id);
    const ownerPages = await shared(adminCookie);
    const beePages = await shared(beeCookie);
    expect(ownerPages).toHaveLength(1);
    expect(beePages).toHaveLength(1);
    expect(
      (await call(beeCookie, "GET", `/api/memory/${ownerPages[0]}`)).statusCode,
    ).toBe(404);
  });

  it("lets a user's bots reach only the internal hostnames the admin opened to them (step 2)", async () => {
    const access = (cookie: string, bot: string, hostnames?: string[]) =>
      hostnames === undefined
        ? call(cookie, "GET", `/api/bots/${bot}/internal-access`)
        : call(cookie, "PUT", `/api/bots/${bot}/internal-access`, {
            hostnames,
          });
    // Nothing opened yet: no internal hostname for the user's bot.
    expect((await access(beeCookie, beeBotId)).json()).toEqual({
      hostnames: [],
      allowed: [],
    });
    expect(
      (await access(beeCookie, beeBotId, [`nas.${HOME}`])).statusCode,
    ).toBe(400);
    // The admin's own bots may list any internal hostname.
    const own = await access(adminCookie, ownerBotId, [`ha.${HOME}`]);
    expect(own.json()).toEqual({ hostnames: [`ha.${HOME}`], allowed: null });

    // Only the admin sets allowlists, and not their own.
    const path = `/api/users/${beeId}/internal-hosts`;
    expect(
      (await call(beeCookie, "PUT", path, { hostnames: [`nas.${HOME}`] }))
        .statusCode,
    ).toBe(403);
    expect(
      (
        await call(
          adminCookie,
          "PUT",
          `/api/users/${FIRST_ADMIN_ID}/internal-hosts`,
          {
            hostnames: [],
          },
        )
      ).statusCode,
    ).toBe(400);
    const opened = await call(adminCookie, "PUT", path, {
      hostnames: [`NAS.${HOME}`, `photos.${HOME}`],
    });
    expect(opened.json()).toEqual({
      hostnames: [`nas.${HOME}`, `photos.${HOME}`],
    });

    // The user's bot lists one of them; anything else is refused.
    expect(
      (await access(beeCookie, beeBotId, [`nas.${HOME}`, `ha.${HOME}`]))
        .statusCode,
    ).toBe(400);
    const listed = await access(beeCookie, beeBotId, [`nas.${HOME}`]);
    expect(listed.json()).toEqual({
      hostnames: [`nas.${HOME}`],
      allowed: [`nas.${HOME}`, `photos.${HOME}`],
    });

    // The proxy's view gives a sandbox of the bot only what is open.
    await core.sql`insert into sandboxes (bot_id, claim_name, claim_state, status, token_hash)
      values (${beeBotId}, ${"bot-" + beeBotId}, 'present', 'ready', '\\x01'::bytea)`;
    const view = async () =>
      (
        await core.sql<{ home_access: string[] }[]>`
          select home_access from home_proxy_access where bot_id = ${beeBotId}`
      )[0]?.home_access;
    expect(await view()).toEqual([`nas.${HOME}`]);

    // Closing a hostname takes it off the bot at once.
    await call(adminCookie, "PUT", path, { hostnames: [`photos.${HOME}`] });
    expect((await access(beeCookie, beeBotId)).json()).toEqual({
      hostnames: [],
      allowed: [`photos.${HOME}`],
    });
    expect(await view()).toEqual([]);
    const users = await call(adminCookie, "GET", "/api/users");
    expect(
      users
        .json<{ username: string; internalHosts: string[] | null }[]>()
        .map((u) => [u.username, u.internalHosts]),
    ).toEqual([
      ["owner", null],
      ["bee", [`photos.${HOME}`]],
    ]);
  });

  it("takes turns by user, refuses runs past the daily limit, and counts use (step 3)", async () => {
    await core.sql`update runs set status = 'succeeded', ended_at = now() where status in ('queued', 'running')`;
    // The admin started a run just now; the other user has not today.
    await core.sql`update runs set started_at = now() where bot_id = ${ownerBotId}`;
    const ownerChat = await insertRun(core.sql, {
      botId: ownerBotId,
      origin: "owner",
    });
    const beeTimer = await insertRun(core.sql, {
      botId: beeBotId,
      origin: "timer",
    });
    // The other user's timer run goes first, though the admin's is an
    // older, higher-priority chat run: turns go by who ran least recently.
    expect((await takeNext(core.sql))?.id).toBe(beeTimer);
    await core.sql`update runs set status = 'succeeded' where id = ${beeTimer}`;
    expect((await takeNext(core.sql))?.id).toBe(ownerChat);
    await core.sql`update runs set status = 'succeeded' where id = ${ownerChat}`;

    // Limits: only the admin sets them; a run past the daily one is refused.
    const limitsPath = `/api/users/${beeId}/limits`;
    expect(
      (await call(beeCookie, "PUT", limitsPath, { runsPerDay: 99 })).statusCode,
    ).toBe(403);
    expect(
      (await call(adminCookie, "PUT", limitsPath, { runsPerDay: -1 }))
        .statusCode,
    ).toBe(400);
    const set = await call(adminCookie, "PUT", limitsPath, { runsPerDay: 1 });
    expect(set.json()).toEqual({ runsPerDay: 1, attachmentMb: 500 });
    const [conv] = await core.sql<{ id: string }[]>`
      select id from conversations where bot_id = ${beeBotId} limit 1`;
    const [turn] = await core.sql<{ id: string }[]>`
      insert into conversation_turns (conversation_id, seq, role, text, created_at)
      values (${conv?.id ?? ""}, 900, 'owner', 'hello', now()) returning id`;
    const refused = await queueOwnerRun(core.sql, {
      botId: beeBotId,
      conversationId: conv?.id ?? "",
      turnId: turn?.id ?? "",
    });
    const [r] = await core.sql<{ status: string; failure: string }[]>`
      select status, failure from runs where id = ${refused}`;
    expect(r).toEqual({ status: "skipped", failure: "daily_limit" });
    const [mark] = await core.sql<{ text: string }[]>`
      select text from conversation_turns where run_id = ${refused} and role = 'mark'`;
    expect(mark?.text).toBe(
      "Your daily limit of 1 runs is reached; it resets at midnight.",
    );
    // The admin's own runs are not limited by another user's limit.
    const [ok] = await core.sql<{ status: string }[]>`
      select status from runs where id = ${await insertRun(core.sql, { botId: ownerBotId, origin: "timer" })}`;
    expect(ok?.status).toBe("queued");

    // Sandbox minutes: the trigger opens a row at ready and closes it after.
    await core.sql`update sandboxes set status = 'stopped' where bot_id = ${beeBotId}`;
    await core.sql`delete from sandbox_use`;
    await core.sql`update sandboxes set status = 'ready' where bot_id = ${beeBotId}`;
    await core.sql`update sandbox_use set started_at = now() - interval '30 minutes' where bot_id = ${beeBotId}`;
    await core.sql`update sandboxes set status = 'stopped' where bot_id = ${beeBotId}`;
    const usage = (await call(beeCookie, "GET", "/api/me/usage")).json<{
      limits: { runsPerDay: number };
      today: { runs: number; sandboxMinutes: number };
    }>();
    expect(usage.limits.runsPerDay).toBe(1);
    expect(usage.today.runs).toBe(1);
    expect(usage.today.sandboxMinutes).toBe(30);
    expect(
      (await call(adminCookie, "GET", `/api/users/${beeId}/usage`)).json(),
    ).toEqual(usage);
    // Defaults are the admin's too.
    expect(
      (
        await call(adminCookie, "PUT", "/api/limits/defaults", {
          attachmentMb: 50,
        })
      ).json(),
    ).toEqual({ runsPerDay: 200, attachmentMb: 50 });
    expect(
      (await call(beeCookie, "GET", "/api/limits/defaults")).statusCode,
    ).toBe(403);
  });

  it("lets only the admin say when watches check", async () => {
    setWatchAccess({
      names: () => ["line"],
      declaration: () => LINE_DECLARATION,
    } as unknown as WatchAccess);
    try {
      const put = (cookie: string, body: unknown) =>
        call(cookie, "PUT", "/api/watch-timing/line", body);
      expect((await put(beeCookie, { everyMinutes: 30 })).statusCode).toBe(403);
      expect(
        (await call(beeCookie, "GET", "/api/watch-timing")).statusCode,
      ).toBe(403);
      expect((await put(adminCookie, { everyMinutes: 0 })).statusCode).toBe(
        400,
      );
      expect((await put(adminCookie, { everyMinutes: 30 })).json()).toEqual({
        integration: "line",
        title: "LINE",
        everyMinutes: 30,
        hours: { from: "07:00", to: "23:00" },
      });
      expect(
        (await call(adminCookie, "GET", "/api/watch-timing")).json(),
      ).toMatchObject([{ integration: "line", everyMinutes: 30 }]);
    } finally {
      setWatchAccess(undefined);
    }
  });

  it("keeps each user's integration events to their own bots (step 4)", async () => {
    // A user's bot may now be granted an account integration.
    for (const [cookie, bot] of [
      [adminCookie, ownerBotId],
      [beeCookie, beeBotId],
    ] as const) {
      for (const integration of ["line", "freshrss"]) {
        const r = await call(
          cookie,
          "PUT",
          `/api/bots/${bot}/grants/${integration}`,
          { capabilities: ["events", "read"] },
        );
        expect(r.statusCode, `${integration} for ${bot}`).toBe(200);
      }
    }
    // The same chat, message id and feed article in both accounts, as when
    // two users are in one LINE group or follow one feed.
    const sent = new Date(Date.now() - 60_000).toISOString();
    const event = (
      account: string,
      integration: string,
      chatName: string,
      body: string,
    ) => core.sql`
      insert into events (integration, account, external_id, chat_id, chat_kind,
        chat_name, sender_id, kind, body, sent_at)
      values (${integration}, ${account}, 'same-id',
        ${integration === "line" ? "same-chat" : "same-feed"},
        ${integration === "line" ? "group" : "feed"}, ${chatName}, 's1',
        ${integration === "line" ? "text" : "article"}, ${body},
        ${sent}::timestamptz)`;
    const before = await core.sql<{ seq: string }[]>`
      select coalesce(max(seq), 0) as seq from events`;
    await event(FIRST_ADMIN_ID, "line", "Owner's name", "for the owner");
    await event(beeId, "line", "Bee's name", "for bee");
    await event(FIRST_ADMIN_ID, "freshrss", "Owner feed", "owner article");
    await event(beeId, "freshrss", "Bee feed", "bee article");

    const grants = dbGrantReader(core.sql);
    const line = new LineQueries({ sql: core.sql, grants });
    const window = {
      from: new Date(Date.now() - 3_600_000).toISOString(),
      to: new Date(Date.now() + 60_000).toISOString(),
      limit: 10,
    };
    const lineText = async (bot: string) =>
      (await line.messagesInWindow(bot, window)).result.messages.map(
        (m) => m.text,
      );
    expect(await lineText(ownerBotId)).toEqual(["for the owner"]);
    expect(await lineText(beeBotId)).toEqual(["for bee"]);
    const chats = await line.chatsActive(beeBotId, { since: window.from });
    expect(chats.result.chats.map((c) => c.chatName)).toEqual(["Bee's name"]);

    const fresh = new FreshrssQueries(core.sql as never, grants);
    const articles = async (bot: string) =>
      (await fresh.articlesInWindow(bot, window)).articles.map((a) => a.text);
    expect(await articles(ownerBotId)).toEqual(["owner article"]);
    expect(await articles(beeBotId)).toEqual(["bee article"]);
    expect((await fresh.article(beeBotId, { id: "same-id" }))?.text).toBe(
      "bee article",
    );

    // A chat name on a card or trigger is the bot's own user's.
    expect(await chatNames(core.sql, ["same-chat"], [beeBotId])).toEqual({
      "same-chat": "Bee's name",
    });

    // A trigger scan gives a bot only its user's events.
    const [trig] = await core.sql<{ id: string }[]>`
      insert into triggers (bot_id, label, integration, filter, instruction, scan_seq)
      values (${beeBotId}, 'feeds', 'freshrss',
        '{"chatKind":null,"chatIds":null,"excludeChatIds":null,"fromOwner":null,"mentionsOwner":null,"kinds":null}',
        'x', ${Number(before[0]?.seq ?? 0)})
      returning id`;
    await triggerTick({
      sql: core.sql,
      config: { ...RUNS_DEFAULTS, timeZone: "Asia/Bangkok" } as never,
    });
    const batched = await core.sql<{ account: string }[]>`
      select e.account from batch_events be
      join batches b on b.id = be.batch_id join events e on e.seq = be.event_seq
      where b.trigger_id = ${trig?.id ?? ""}`;
    expect(batched.map((r) => r.account)).toEqual([beeId]);
    await core.sql`delete from triggers where id = ${trig?.id ?? ""}`;
  });

  it("keeps the users page and invites to the admin, and disabling signs out", async () => {
    expect((await call(beeCookie, "GET", "/api/users")).statusCode).toBe(403);
    expect((await call(beeCookie, "POST", "/api/invites")).statusCode).toBe(
      403,
    );
    const users = await call(adminCookie, "GET", "/api/users");
    expect(
      users
        .json<{ username: string; bots: number }[]>()
        .map((u) => [u.username, u.bots]),
    ).toEqual([
      ["owner", 1],
      ["bee", 1],
    ]);
    // The admin cannot disable or delete themselves.
    expect(
      (
        await call(adminCookie, "PATCH", `/api/users/${FIRST_ADMIN_ID}`, {
          status: "disabled",
        })
      ).statusCode,
    ).toBe(403);

    const off = await call(adminCookie, "PATCH", `/api/users/${beeId}`, {
      status: "disabled",
    });
    expect(off.statusCode).toBe(200);
    expect((await call(beeCookie, "GET", "/api/me")).statusCode).toBe(401);

    const gone = await call(adminCookie, "DELETE", `/api/users/${beeId}`);
    expect(gone.statusCode).toBe(204);
    const left = await core.sql`select 1 from bots where user_id = ${beeId}`;
    expect(left).toHaveLength(0);
    // Step 4: their events go with them; the admin's stay.
    const events = await core.sql<{ account: string }[]>`
      select distinct account from events`;
    expect(events.map((e) => e.account)).toEqual([FIRST_ADMIN_ID]);
  });
});
