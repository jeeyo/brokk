// Migration 0009 (Phase 9): a bot's conversations are merged into its oldest
// one, with a `mark` turn where each later one starts; runs and requests
// move with them; an empty checkpoint keeps the bot's history to the newest
// one; a bot without a conversation gets one; one per bot from then on.
//
// The migrations up to 0008 are applied by hand, data is added, then 0009.
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrationsFolder } from "../src/migrations.js";
import { adminUrl, createTestDatabase, type TestDatabase } from "./helpers.js";

const BEFORE = [
  "0000_init",
  "0001_sessions_display_name",
  "0002_pg_trgm",
  "0003_line_events",
  "0004_runs",
  "0005_memory",
  "0006_calendar",
  "0007_views_push",
  "0008_sandboxes",
];

async function apply(sql: postgres.Sql, tag: string): Promise<void> {
  const text = await readFile(`${migrationsFolder}/${tag}.sql`, "utf8");
  for (const statement of text.split("--> statement-breakpoint")) {
    if (statement.trim() !== "") await sql.unsafe(statement);
  }
}

describe.skipIf(!adminUrl)("migration 0009 on PostgreSQL 17", () => {
  let db: TestDatabase;
  let sql: postgres.Sql;

  beforeAll(async () => {
    db = await createTestDatabase();
    sql = postgres(db.ownerUrl, { max: 1, onnotice: () => {} });
    for (const tag of BEFORE) await apply(sql, tag);
  }, 60_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    await db?.drop();
  });

  it("merges each bot's conversations into its oldest, in order, and leaves one per bot", async () => {
    const ids = await sql<{ id: string }[]>`
      insert into bots (name, instructions) values ('many', 'x'), ('none', 'x'), ('one', 'x')
      returning id`;
    const [many, none, one] = ids.map((r) => r.id) as [string, string, string];
    const conv = async (bot: string, title: string | null, day: number) =>
      (
        await sql<{ id: string }[]>`
          insert into conversations (bot_id, title, created_at)
          values (${bot}, ${title}, ${`2026-11-0${day}T10:00:00Z`}::timestamptz) returning id`
      )[0]?.id as string;
    const turn = async (c: string, seq: number, text: string) =>
      sql`insert into conversation_turns (conversation_id, seq, role, text)
          values (${c}, ${seq}, 'owner', ${text})`;

    const first = await conv(many, "Setup", 1);
    const second = await conv(many, null, 2);
    const third = await conv(many, "Lunch", 3);
    await turn(first, 1, "a");
    await turn(first, 2, "b");
    await turn(second, 1, "c");
    await turn(third, 1, "d");
    await turn(third, 2, "e");
    await sql`insert into conversation_checkpoints (conversation_id, through_seq, text)
              values (${first}, 2, 'old summary')`;
    const run = (
      await sql<{ id: string }[]>`
        insert into runs (bot_id, origin, status, priority, conversation_id) values (${many}, 'owner', 'succeeded', 0, ${second})
        returning id`
    )[0]?.id;
    const onlyOne = await conv(one, "Only", 4);
    await turn(onlyOne, 1, "z");

    await apply(sql, "0009_one_conversation");

    const convs = await sql<
      { bot_id: string; id: string; read_seq: number; title: string | null }[]
    >`
      select bot_id, id, read_seq, title from conversations order by created_at`;
    expect(convs.map((c) => [c.bot_id, c.id, c.read_seq])).toEqual([
      [many, first, 7],
      [one, onlyOne, 1],
      [none, expect.any(String), 0],
    ]);
    expect(convs[0]?.title).toBeNull();

    const turns = await sql<{ seq: number; role: string; text: string }[]>`
      select seq, role, text from conversation_turns where conversation_id = ${first} order by seq`;
    expect(turns).toEqual([
      { seq: 1, role: "owner", text: "a" },
      { seq: 2, role: "owner", text: "b" },
      {
        seq: 3,
        role: "mark",
        text: "Conversation without a title, started 2026-11-02, continues here.",
      },
      { seq: 4, role: "owner", text: "c" },
      {
        seq: 5,
        role: "mark",
        text: 'Conversation "Lunch", started 2026-11-03, continues here.',
      },
      { seq: 6, role: "owner", text: "d" },
      { seq: 7, role: "owner", text: "e" },
    ]);

    // The bot is given the newest conversation only, as before.
    expect(
      await sql`select through_seq, text from conversation_checkpoints where conversation_id = ${first}`,
    ).toEqual([{ through_seq: 5, text: "" }]);
    expect(
      await sql`select conversation_id from runs where id = ${run as string}`,
    ).toEqual([{ conversation_id: first }]);
    // A bot with one conversation is left as it was.
    expect(
      await sql`select count(*)::int as n from conversation_checkpoints where conversation_id = ${onlyOne}`,
    ).toEqual([{ n: 0 }]);

    await expect(
      sql`insert into conversations (bot_id) values (${one})`,
    ).rejects.toMatchObject({ code: "23505" });
  });
});
