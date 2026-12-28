// Phase 11 step 5 against a real PostgreSQL 17, through the real server and
// services: the admin publishes a bot; a second user installs their own copy
// (granting needs one by one, filling a trigger's chats), the admin
// publishes version 2, and the second user takes the update whole, with
// every new need, or not at all. Publisher and admin rights, and removal.
// Skipped when BROKK_TEST_DATABASE_URL is not set.

import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import {
  CALDAV_DECLARATION,
  FRESHRSS_DECLARATION,
} from "@brokk/integration-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { OidcLogin } from "../auth/oidc.js";
import { SESSION_COOKIE, Sessions, sign } from "../auth/session.js";
import { DbSessionStore } from "../auth/session-store.js";
import { RUNS_DEFAULTS } from "../config.js";
import { buildServer } from "../http/server.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { noRunInstruments } from "../observe/instruments.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { testConfig } from "../test-support.js";
import { setWatchAccess } from "../watches/access.js";
import type {
  InstallResult,
  PublishPreview,
  RegistryBotView,
  RegistryListItem,
  UpdatePreview,
} from "./types.js";
import type { BotSummary, BotView } from "../services.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const origin = testConfig.publicOrigin;

describe.skipIf(!adminUrl)("the registry on PostgreSQL 17", () => {
  const database = `brokk_coretest_registry_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let app: FastifyInstance;
  let adminCookie: string;
  let beeCookie: string;
  let beeId: string;
  let sourceBotId: string;
  let registryBotId: string;
  let installedId: string;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 4 });
    await core.sql`
      insert into integrations (name, capabilities) values
        ('freshrss', '{events,read}'), ('caldav', '{read,action}')
      on conflict (name) do nothing`;
    const store = new DbSessionStore(core.db);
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

    // A second user, by invite.
    const made = await call(adminCookie, "POST", "/api/invites");
    const token = new URL(made.json<{ url: string }>().url).pathname.split(
      "/",
    )[2] as string;
    const ok = await app.inject({
      method: "POST",
      url: `/api/invites/${token}/accept`,
      headers: { origin, "content-type": "application/json" },
      payload: JSON.stringify({
        username: "bee",
        displayName: "Bee",
        password: "a long enough password",
      }),
    });
    beeCookie = String(ok.headers["set-cookie"] ?? "").split(";")[0] as string;
    beeId = (await call(beeCookie, "GET", "/api/me")).json<{ userId: string }>()
      .userId;
  }, 60_000);

  afterAll(async () => {
    setWatchAccess(undefined);
    await app?.close();
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  function call(
    cookie: string,
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    body?: unknown,
  ) {
    return app.inject({
      method,
      url,
      headers: {
        cookie,
        origin,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
  }

  /** A FreshRSS event in a user's account, so they have a feed to pick. */
  async function feedEvent(account: string, chatId: string, name: string) {
    await core.sql`
      insert into events (integration, account, external_id, chat_id, chat_kind, chat_name,
        sender_id, kind, body, sent_at)
      values ('freshrss', ${account}, ${randomBytes(6).toString("hex")}, ${chatId}, 'feed', ${name},
        'author', 'article', 'text', now())`;
  }

  it("shows what publishing shares, without the publisher's chats", async () => {
    const bot = await call(adminCookie, "POST", "/api/bots", {
      name: "Butler",
      instructions: "Sum up the news.",
    });
    sourceBotId = bot.json<BotView>().id;
    await call(adminCookie, "PUT", `/api/bots/${sourceBotId}/grants/freshrss`, {
      capabilities: ["events", "read"],
    });
    expect(
      (
        await call(adminCookie, "POST", `/api/bots/${sourceBotId}/timers`, {
          label: "Morning",
          schedule: { times: ["07:00"], days: null },
          instruction: "Sum up the night.",
        })
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await call(adminCookie, "POST", `/api/bots/${sourceBotId}/triggers`, {
          label: "Badminton",
          integration: "freshrss",
          filter: {
            chatKind: "feed",
            chatIds: ["owner/feed/1"],
            fromOwner: null,
          },
          instruction: "Post new articles.",
        })
      ).statusCode,
    ).toBe(201);

    const preview = (
      await call(adminCookie, "GET", `/api/bots/${sourceBotId}/publish`)
    ).json<PublishPreview>();
    expect(preview).toMatchObject({
      registryBotId: null,
      number: 1,
      name: "Butler",
    });
    expect(preview.content.triggers[0]).toMatchObject({ needsChats: true });
    expect(JSON.stringify(preview)).not.toContain("owner/feed/1");
  });

  it("publishes version 1 and lists it for every user", async () => {
    expect(
      (await call(adminCookie, "POST", `/api/bots/${sourceBotId}/publish`, {}))
        .statusCode,
    ).toBe(400); // a description is needed
    const res = await call(
      adminCookie,
      "POST",
      `/api/bots/${sourceBotId}/publish`,
      {
        description: "A morning news digest.",
      },
    );
    expect(res.statusCode).toBe(200);
    const rb = res.json<RegistryBotView>();
    registryBotId = rb.id;
    expect(rb).toMatchObject({
      slug: "butler",
      publisher: "Owner",
      mine: true,
    });
    expect(rb.versions.map((v) => v.number)).toEqual([1]);

    const list = (await call(beeCookie, "GET", "/api/registry")).json<
      RegistryListItem[]
    >();
    expect(list.map((r) => [r.name, r.mine, r.newest.number])).toEqual([
      ["Butler", false, 1],
    ]);
    // The same content again is not a version.
    const again = await call(
      adminCookie,
      "POST",
      `/api/bots/${sourceBotId}/publish`,
      {
        notes: "Nothing.",
      },
    );
    expect(again.json()).toEqual({ error: "conflict", field: "content" });
  });

  it("installs the user's own copy with only what they grant", async () => {
    await feedEvent(beeId, "bee/feed/9", "Bee's feed");
    const chats = await call(
      beeCookie,
      "GET",
      "/api/registry/chats?integration=freshrss",
    );
    expect(chats.json()).toEqual([
      { id: "bee/feed/9", name: "Bee's feed", kind: "feed" },
    ]);

    const rb = (
      await call(beeCookie, "GET", `/api/registry/bots/${registryBotId}`)
    ).json<RegistryBotView>();
    const v1 = rb.versions[0]?.id as string;
    // Nothing the version does not ask for.
    const greedy = await call(
      beeCookie,
      "POST",
      `/api/registry/versions/${v1}/install`,
      {
        grants: { integrations: { caldav: ["read"] }, tools: [] },
      },
    );
    expect(greedy.json()).toEqual({ error: "bad_input", field: "grants" });

    // A bot named like the published one already: the copy is "Butler 2".
    await call(beeCookie, "POST", "/api/bots", {
      name: "Butler",
      instructions: "",
    });
    const res = await call(
      beeCookie,
      "POST",
      `/api/registry/versions/${v1}/install`,
      {
        grants: { integrations: { freshrss: ["events", "read"] }, tools: [] },
        chats: [["bee/feed/9"]],
      },
    );
    expect(res.statusCode).toBe(201);
    const out = res.json<InstallResult>();
    installedId = out.bot.id;
    expect(out.leftOut).toEqual([]);
    expect(out.bot).toMatchObject({
      name: "Butler 2",
      instructions: "Sum up the news.",
      registry: {
        installedFrom: { registryBotId, version: 1, updateAvailable: null },
        publishedAs: null,
      },
    });
    expect(out.bot.timers.map((t) => [t.label, t.enabled])).toEqual([
      ["Morning", true],
    ]);
    expect(out.bot.triggers[0]).toMatchObject({
      label: "Badminton",
      enabled: true,
      filter: { chatIds: ["bee/feed/9"] },
    });
    // The admin cannot see the copy; the install count can.
    expect(
      (await call(adminCookie, "GET", `/api/bots/${installedId}`)).statusCode,
    ).toBe(404);
    expect(
      (
        await call(adminCookie, "GET", `/api/registry/bots/${registryBotId}`)
      ).json<RegistryBotView>().installs,
    ).toBe(1);
  });

  it("starts a trigger off when its chats are left empty, and leaves out one it cannot make", async () => {
    const rb = (
      await call(beeCookie, "GET", `/api/registry/bots/${registryBotId}`)
    ).json<RegistryBotView>();
    const v1 = rb.versions[0]?.id as string;
    const noChats = await call(
      beeCookie,
      "POST",
      `/api/registry/versions/${v1}/install`,
      {
        grants: { integrations: { freshrss: ["events", "read"] }, tools: [] },
      },
    );
    expect(noChats.json<InstallResult>().bot.triggers[0]).toMatchObject({
      enabled: false,
    });
    // Without `events` on FreshRSS the trigger cannot be made.
    const noEvents = await call(
      beeCookie,
      "POST",
      `/api/registry/versions/${v1}/install`,
      {
        grants: { integrations: { freshrss: ["read"] }, tools: [] },
      },
    );
    const out = noEvents.json<InstallResult>();
    expect(out.leftOut).toEqual(["Badminton"]);
    expect(out.bot.triggers).toEqual([]);
    for (const id of [noChats.json<InstallResult>().bot.id, out.bot.id])
      await call(beeCookie, "DELETE", `/api/bots/${id}`);
  });

  it("offers version 2, and takes it whole with every new need or not at all", async () => {
    await call(adminCookie, "PATCH", `/api/bots/${sourceBotId}`, {
      instructions: "Sum up the news, in Thai.",
    });
    await call(adminCookie, "PUT", `/api/bots/${sourceBotId}/grants/caldav`, {
      capabilities: ["read"],
    });
    const v2 = await call(
      adminCookie,
      "POST",
      `/api/bots/${sourceBotId}/publish`,
      {
        notes: "Thai, and reads your calendar.",
      },
    );
    expect(v2.json<RegistryBotView>().versions.map((v) => v.number)).toEqual([
      2, 1,
    ]);

    const summary = (await call(beeCookie, "GET", "/api/bots")).json<
      BotSummary[]
    >();
    expect(summary.find((b) => b.id === installedId)?.updateAvailable).toBe(2);

    // The user changed the morning timer: the update screen says it goes.
    const timerId = (
      await call(beeCookie, "GET", `/api/bots/${installedId}`)
    ).json<BotView>().timers[0]?.id as string;
    await call(beeCookie, "PATCH", `/api/timers/${timerId}`, {
      schedule: { times: ["08:00"], days: null },
    });
    const preview = (
      await call(beeCookie, "GET", `/api/bots/${installedId}/update`)
    ).json<UpdatePreview>();
    expect(preview).toMatchObject({
      from: 1,
      to: { number: 2, notes: "Thai, and reads your calendar." },
      changed: { instructions: false, timers: true, triggers: false },
      newNeeds: { integrations: { caldav: ["read"] }, tools: [] },
      chats: [["bee/feed/9"]],
    });

    // Leaving the new need unticked declines the update: nothing changes.
    const partial = await call(
      beeCookie,
      "POST",
      `/api/bots/${installedId}/update`,
      {
        version: 2,
        grants: { integrations: {}, tools: [] },
        chats: preview.chats,
      },
    );
    expect(partial.json()).toEqual({ error: "bad_input", field: "grants" });
    const unchanged = (
      await call(beeCookie, "GET", `/api/bots/${installedId}`)
    ).json<BotView>();
    expect(unchanged.instructions).toBe("Sum up the news.");
    expect(unchanged.registry.installedFrom?.version).toBe(1);

    const res = await call(
      beeCookie,
      "POST",
      `/api/bots/${installedId}/update`,
      {
        version: 2,
        grants: preview.newNeeds,
        chats: preview.chats,
      },
    );
    expect(res.statusCode).toBe(200);
    const bot = res.json<InstallResult>().bot;
    expect(bot.instructions).toBe("Sum up the news, in Thai.");
    expect(bot.timers.map((t) => t.schedule.times)).toEqual([["07:00"]]);
    expect(bot.triggers[0]).toMatchObject({
      enabled: true,
      filter: { chatIds: ["bee/feed/9"] },
    });
    expect(bot.grants).toEqual([
      { integration: "caldav", capabilities: ["read"] },
      { integration: "freshrss", capabilities: ["events", "read"] },
    ]);
    expect(bot.registry.installedFrom).toMatchObject({
      version: 2,
      updateAvailable: null,
    });
  });

  it("never asks again on update for a need left unticked at install", async () => {
    const rb = (
      await call(beeCookie, "GET", `/api/registry/bots/${registryBotId}`)
    ).json<RegistryBotView>();
    const v1 = rb.versions.find((v) => v.number === 1)?.id as string;
    // FreshRSS `events` left unticked at install.
    const installed = (
      await call(beeCookie, "POST", `/api/registry/versions/${v1}/install`, {
        grants: { integrations: { freshrss: ["read"] }, tools: [] },
      })
    ).json<InstallResult>().bot.id;
    const preview = (
      await call(beeCookie, "GET", `/api/bots/${installed}/update`)
    ).json<UpdatePreview>();
    // Only what version 2 adds; `events` is not new.
    expect(preview.newNeeds).toEqual({
      integrations: { caldav: ["read"] },
      tools: [],
    });
    const taken = await call(
      beeCookie,
      "POST",
      `/api/bots/${installed}/update`,
      { version: 2, grants: preview.newNeeds, chats: preview.chats },
    );
    expect(taken.statusCode).toBe(200);
    const bot = (
      await call(beeCookie, "GET", `/api/bots/${installed}`)
    ).json<BotView>();
    expect(bot.grants).toEqual([
      { integration: "caldav", capabilities: ["read"] },
      { integration: "freshrss", capabilities: ["read"] },
    ]);
    await call(beeCookie, "DELETE", `/api/bots/${installed}`);
  });

  it("dismisses an offer until a newer version", async () => {
    await call(adminCookie, "PATCH", `/api/bots/${sourceBotId}`, {
      instructions: "v3",
    });
    await call(adminCookie, "POST", `/api/bots/${sourceBotId}/publish`, {
      notes: "Three.",
    });
    const offer = async () =>
      (await call(beeCookie, "GET", "/api/bots"))
        .json<BotSummary[]>()
        .find((b) => b.id === installedId)?.updateAvailable;
    expect(await offer()).toBe(3);
    expect(
      (
        await call(
          beeCookie,
          "POST",
          `/api/bots/${installedId}/update/dismiss`,
          { version: 3 },
        )
      ).statusCode,
    ).toBe(204);
    expect(await offer()).toBeNull();
  });

  it("keeps deprecating and unpublishing to the publisher, and removing to the admin", async () => {
    const rb = (
      await call(adminCookie, "GET", `/api/registry/bots/${registryBotId}`)
    ).json<RegistryBotView>();
    const v3 = rb.versions[0]?.id as string;
    expect(
      (
        await call(beeCookie, "PATCH", `/api/registry/versions/${v3}`, {
          deprecated: true,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await call(adminCookie, "PATCH", `/api/registry/versions/${v3}`, {
          deprecated: true,
        })
      ).json(),
    ).toMatchObject({ number: 3, deprecated: true });
    expect(
      (
        await call(
          beeCookie,
          "POST",
          `/api/registry/bots/${registryBotId}/unpublish`,
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (await call(beeCookie, "DELETE", `/api/registry/bots/${registryBotId}`))
        .statusCode,
    ).toBe(403);

    expect(
      (
        await call(
          adminCookie,
          "POST",
          `/api/registry/bots/${registryBotId}/unpublish`,
        )
      ).statusCode,
    ).toBe(204);
    expect((await call(beeCookie, "GET", "/api/registry")).json()).toEqual([]);
    expect(
      (await call(beeCookie, "GET", `/api/registry/bots/${registryBotId}`))
        .statusCode,
    ).toBe(404);
    // The installed copy keeps working, with no offers.
    const bot = (
      await call(beeCookie, "GET", `/api/bots/${installedId}`)
    ).json<BotView>();
    expect(bot.registry.installedFrom).toMatchObject({
      version: 2,
      updateAvailable: null,
    });

    expect(
      (await call(adminCookie, "DELETE", `/api/registry/bots/${registryBotId}`))
        .statusCode,
    ).toBe(204);
    const all = (await call(adminCookie, "GET", "/api/registry?all=true")).json<
      RegistryListItem[]
    >();
    expect(all.map((r) => r.status)).toEqual(["removed"]);
    // A removed bot takes no more versions.
    await call(adminCookie, "PATCH", `/api/bots/${sourceBotId}`, {
      instructions: "v4",
    });
    expect(
      (
        await call(adminCookie, "POST", `/api/bots/${sourceBotId}/publish`, {
          notes: "Four.",
        })
      ).statusCode,
    ).toBe(403);
  });

  it("shares watches for the installer's own name and chats, and an update replaces them", async () => {
    setWatchAccess({
      names: () => ["freshrss", "caldav"],
      declaration: (n) =>
        ({ freshrss: FRESHRSS_DECLARATION, caldav: CALDAV_DECLARATION })[n],
      read: async () => ({}),
    });
    const src = (
      await call(adminCookie, "POST", "/api/bots", {
        name: "Watcher",
        instructions: "Watch.",
      })
    ).json<BotView>().id;
    const publish = (notes: string) =>
      call(adminCookie, "POST", `/api/bots/${src}/publish`, {
        description: "Watches.",
        notes,
      });
    await call(adminCookie, "PUT", `/api/bots/${src}/grants/freshrss`, {
      capabilities: ["events", "read"],
    });
    // As a version from before watches were shared.
    const listing = (await publish("One.")).json<RegistryBotView>();
    await core.sql`
      update registry_versions set content = content - 'watches'
      where registry_bot_id = ${listing.id}`;
    const v1 = listing.versions[0]?.id as string;
    const grants = {
      integrations: { freshrss: ["events", "read"] },
      tools: [],
    };
    const copy = (
      await call(beeCookie, "POST", `/api/registry/versions/${v1}/install`, {
        grants,
      })
    ).json<InstallResult>().bot;
    expect(copy.watches).toEqual([]);
    const watch = (cookie: string, bot: string, body: object) =>
      call(cookie, "POST", `/api/bots/${bot}/watches`, {
        label: "Needs you",
        source: {
          kind: "events",
          integration: "freshrss",
          filter: { chatIds: ["owner/feed/1"] },
        },
        choices: ["asks Owner a question"],
        instruction: "Tell me.",
        ...body,
      });
    // The user's own watch, which an old version leaves alone.
    expect(
      (
        await watch(beeCookie, copy.id, {
          choices: ["asks Bee something"],
          ownerNames: ["Bumble"],
          source: {
            kind: "events",
            integration: "freshrss",
            filter: { chatIds: ["bee/feed/9"] },
          },
        })
      ).statusCode,
    ).toBe(201);
    await call(adminCookie, "PATCH", `/api/bots/${src}`, {
      instructions: "Watch well.",
    });
    const v2 = (await publish("Two.")).json<RegistryBotView>().versions[0];
    await core.sql`
      update registry_versions set content = content - 'watches'
      where id = ${v2?.id as string}`;
    const updateTo = async (version: number, over: object = {}) =>
      (
        await call(beeCookie, "POST", `/api/bots/${copy.id}/update`, {
          version,
          grants: { integrations: {}, tools: [] },
          ...over,
        })
      ).json<InstallResult>();
    const previewOf = async () =>
      (
        await call(beeCookie, "GET", `/api/bots/${copy.id}/update`)
      ).json<UpdatePreview>();
    expect((await previewOf()).changed.watches).toBe(false);
    expect((await updateTo(2)).bot.watches).toHaveLength(1);

    // Version 3 has a watch.
    expect(
      (await watch(adminCookie, src, { ownerNames: ["Boss"] })).statusCode,
    ).toBe(201);
    const v3 = (await publish("Three.")).json<RegistryBotView>().versions[0];
    expect(v3?.content.watches).toMatchObject([
      { needsChats: true, choices: ["asks {owner} a question"] },
    ]);
    expect(JSON.stringify(v3?.content)).not.toMatch(/owner\/feed|Boss/);
    const preview = await previewOf();
    expect(preview.changed.watches).toBe(true);
    expect(preview.watchChats).toEqual([["bee/feed/9"]]);
    const updated = await updateTo(3, { watchChats: preview.watchChats });
    expect(updated.leftOut).toEqual([]);
    // The names the user gave their watch of the same label stay.
    expect(updated.bot.watches).toMatchObject([
      {
        choices: ["asks Bee a question"],
        ownerNames: ["Bumble"],
        enabled: true,
        source: { filter: { chatIds: ["bee/feed/9"] } },
      },
    ]);

    // A new copy: off with no chats picked, left out without the grant.
    const install = async (body: object) =>
      (
        await call(
          beeCookie,
          "POST",
          `/api/registry/versions/${v3?.id}/install`,
          body,
        )
      ).json<InstallResult>();
    expect((await install({ grants })).bot.watches).toMatchObject([
      { enabled: false, choices: ["asks Bee a question"] },
    ]);
    const without = await install({
      grants: { integrations: { freshrss: ["read"] }, tools: [] },
    });
    expect(without.leftOut).toEqual(["Needs you"]);
    expect(without.bot.watches).toEqual([]);
    setWatchAccess(undefined);
    expect((await install({ grants })).leftOut).toEqual(["Needs you"]);
  });
});
