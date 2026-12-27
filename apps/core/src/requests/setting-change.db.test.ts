// Confirming a setting change checks only that setting: two cards from one
// run (target calendar and target task list) can both be confirmed, while a
// card whose setting changed after it was made fails with changed_since.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertBot } from "../bots/store.js";
import { confirmRequest } from "./confirm.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const OPTIONS = { triggerCollectSeconds: 300 };

describe.skipIf(!adminUrl)("setting change cards on PostgreSQL 17", () => {
  const database = `brokk_coretest_setting_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;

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
    await core.sql`truncate bots cascade`;
  });

  async function card(
    bot: string,
    name: string,
    was: string | null,
    value: string,
  ): Promise<string> {
    const rows = await core.sql<{ id: string }[]>`
      insert into requests (kind, subject, action, bot_id, target_id, target_version,
        state, before, after, expires_at)
      select 'confirmation', 'setting', 'change', id, id, updated_at, 'proposed',
        ${JSON.stringify({ name, value: was })}::jsonb, ${JSON.stringify({ name, value })}::jsonb,
        now() + interval '7 days'
      from bots where id = ${bot}
      returning id`;
    return rows[0]?.id as string;
  }

  const stateOf = async (id: string) =>
    (
      await core.sql<{ state: string; failure: string | null }[]>`
        select state, failure from requests where id = ${id}`
    )[0];

  it("confirms both cards from one run, each changing its own setting", async () => {
    const bot = await insertBot(core.sql, { name: "cal", instructions: "x" });
    const calendar = await card(bot, "targetCalendar", null, "owner/events");
    const tasks = await card(bot, "targetTaskList", null, "owner/tasks");

    await confirmRequest(core.sql, calendar, OPTIONS);
    await confirmRequest(core.sql, tasks, OPTIONS);

    expect(await stateOf(calendar)).toEqual({ state: "done", failure: null });
    expect(await stateOf(tasks)).toEqual({ state: "done", failure: null });
    const settings = (
      await core.sql<{ settings: Record<string, unknown> }[]>`
        select settings from bots where id = ${bot}`
    )[0]?.settings;
    expect(settings).toMatchObject({
      targetCalendar: "owner/events",
      targetTaskList: "owner/tasks",
    });
  });

  it("fails a card whose setting changed after it was made", async () => {
    const bot = await insertBot(core.sql, { name: "cal", instructions: "x" });
    const first = await card(bot, "targetCalendar", null, "owner/a");
    const second = await card(bot, "targetCalendar", null, "owner/b");

    await confirmRequest(core.sql, first, OPTIONS);
    await confirmRequest(core.sql, second, OPTIONS);

    expect(await stateOf(first)).toEqual({ state: "done", failure: null });
    expect(await stateOf(second)).toEqual({
      state: "failed",
      failure: "changed_since",
    });
  });
});
