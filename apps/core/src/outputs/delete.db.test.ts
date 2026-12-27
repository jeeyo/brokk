// Deleting removes from the database (Phase 8 addendum, "Done when"):
// a feed post, an alert and a conversation each go when deleted, and
// deleting a bot removes its timers, triggers, conversations, requests,
// feed posts, alerts and runs. Covered elsewhere: a view
// (push/phase6.db.test.ts), a bot's memory pages (memory/memory.db.test.ts)
// and its sandbox row (sandbox/sandbox.db.test.ts).
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertBot } from "../bots/store.js";
import { RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { noRunInstruments } from "../observe/instruments.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import type { Services } from "../services.js";
import { setLineTriggers } from "../schedules/store.js";

// These tests make LINE triggers (off by default).
setLineTriggers(true);

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";

describe.skipIf(!adminUrl)("deleting on PostgreSQL 17", () => {
  const database = `brokk_coretest_delete_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let services: Services;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 4 });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats, platform_state cascade`;
    const config: RunsConfig = {
      ...RUNS_DEFAULTS,
      harnessUrl: "",
      harnessPassword: "",
      workspaceUrl: "",
      workspaceToken: "",
      toolServerUrl: "",
      timeZone: "Asia/Bangkok",
    };
    services = createServices({
      sql: core.sql,
      config,
      heartbeats: dbHeartbeatReader(core.sql),
      grants: dbGrantReader(core.sql),
      line: undefined,
      integrations: () => ["line"],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
    });
  });

  const count = async (table: string, where = "true") =>
    Number(
      (
        await core.sql.unsafe<{ n: string }[]>(
          `select count(*) as n from ${table} where ${where}`,
        )
      )[0]?.n,
    );

  async function botWithEverything() {
    const bot = await insertBot(core.sql, { name: "gone", instructions: "x" });
    // A trigger needs the bot to hold `events` on its integration.
    await core.sql`
      insert into bot_integration_grants (bot_id, integration, capabilities)
      values (${bot}, 'line', ${["read", "events"]}::text[])`;
    const run = (
      await core.sql<{ id: string }[]>`
        insert into runs (bot_id, origin, status, priority)
        values (${bot}, 'timer', 'succeeded', 3) returning id`
    )[0]?.id as string;
    const post = (
      await core.sql<{ id: string }[]>`
        insert into feed_posts (bot_id, run_id, text, coverage)
        values (${bot}, ${run}, 'a post', '{}'::jsonb) returning id`
    )[0]?.id as string;
    const alert = (
      await core.sql<{ id: string }[]>`
        insert into alerts (bot_id, run_id, text, source_event_seqs, coverage)
        values (${bot}, ${run}, 'an alert', '{}'::bigint[], '{}'::jsonb) returning id`
    )[0]?.id as string;
    await core.sql`
      insert into requests (kind, subject, action, bot_id, run_id, state, expires_at)
      values ('confirmation', 'timer', 'create', ${bot}, ${run}, 'proposed', now() + interval '7 days')`;
    await services.schedules.createTimer(bot, {
      label: "Morning",
      schedule: { times: ["07:00"], days: null },
      instruction: "Summarize.",
    });
    await services.schedules.createTrigger(bot, {
      label: "Family",
      integration: "line",
      filter: {},
      instruction: "Decide.",
      collectSeconds: 0,
    });
    const conversation = await services.conversations.create(bot);
    return { bot, run, post, alert, conversation: conversation.id };
  }

  it("removes a feed post, an alert and a conversation from the database", async () => {
    const s = await botWithEverything();
    await services.outputs.removeFeedPost(s.post);
    expect(await count("feed_posts", `id = '${s.post}'`)).toBe(0);
    await services.outputs.removeAlert(s.alert);
    expect(await count("alerts", `id = '${s.alert}'`)).toBe(0);
    await services.conversations.remove(s.conversation);
    expect(await count("conversations", `id = '${s.conversation}'`)).toBe(0);
    // The bot and its run stay.
    expect(await count("bots", `id = '${s.bot}'`)).toBe(1);
    expect(await count("runs", `id = '${s.run}'`)).toBe(1);
  });

  it("removes a bot's timers, triggers, conversations, requests, outputs and runs with it", async () => {
    const s = await botWithEverything();
    const where = `bot_id = '${s.bot}'`;
    for (const t of [
      "timers",
      "triggers",
      "conversations",
      "requests",
      "feed_posts",
      "alerts",
      "runs",
    ])
      expect(await count(t, where), t).toBeGreaterThan(0);
    await services.bots.remove(s.bot);
    expect(await count("bots", `id = '${s.bot}'`)).toBe(0);
    for (const t of [
      "timers",
      "triggers",
      "conversations",
      "requests",
      "feed_posts",
      "alerts",
      "runs",
    ])
      expect(await count(t, where), t).toBe(0);
  });
});
