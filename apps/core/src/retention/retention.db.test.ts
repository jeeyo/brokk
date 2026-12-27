// The retention job against a real PostgreSQL 17 and the LINE fake (Phase 8
// addendum, "The retention job" and "Done when"):
//   - an event stored 366 days before the test clock is deleted and its
//     media day purged in the LINE fake; one stored 364 days before is kept;
//   - the run that read it keeps its times, counts and outcome, and its
//     prompt, output, instruction and tool arguments and results are null;
//   - before, after and source of a proposal and of a confirmation request
//     of that age are null; their state and times are kept;
//   - a heartbeat of that age is deleted;
//   - a second pass the same day does nothing; a pass whose purge fails is
//     tried again 10 minutes later;
//   - feed posts, alerts and memory pages are not touched.
//
// The LINE fake is called in process (its fetch handler), so no port is
// opened. Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not
// set.

import { randomBytes } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import {
  LINE_INTEGRATION,
  createIntegrationClient,
  mediaPath,
} from "@brokk/integration-api";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  createLineFake,
  type LineFake,
} from "../../../../test/fakes/line-fake.ts";
import { resetClock, setClock, TestClock } from "../clock.js";
import { RETENTION_DEFAULTS } from "../config.js";
import type { RetentionInstruments } from "../observe/retention-instruments.js";
import {
  RETENTION_CHECK_MS,
  createRetentionJob,
  readLastDay,
  type Purger,
  type RetentionJob,
} from "./job.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const TOKEN = "ab".repeat(32);
const TZ = "Asia/Bangkok";
const DAY = 86_400_000;
// 04:00 in Bangkok on 19 November 2026: past 03:30.
const T = new Date("2026-11-19T04:00:00+07:00");
const ago = (days: number) => new Date(T.getTime() - days * DAY);

describe.skipIf(!adminUrl)("the retention job on PostgreSQL 17", () => {
  const database = `brokk_coretest_retention_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let mediaDir: string;
  let clock: TestClock;
  let fake: LineFake;
  let failPurge: number;
  let purges: string[];
  let rows: Record<string, number>;
  let passes: string[];
  let job: RetentionJob;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), {
      max: 4,
      applicationName: "brokk-core-retention-test",
    });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats, platform_state cascade`;
    mediaDir = await mkdtemp(join(tmpdir(), "brokk-coretest-retention-"));
    clock = new TestClock(T);
    setClock(clock);
    fake = createLineFake({
      token: TOKEN,
      mediaDir,
      db: core,
      now: () => clock.now(),
      heartbeatIntervalMs: 0,
    });
    const client = createIntegrationClient({
      baseUrl: "http://brokk-line.example.test:8080",
      token: TOKEN,
      integration: LINE_INTEGRATION,
      fetch: (u, init) => fake.handle(new Request(u, init)),
    });
    failPurge = 0;
    purges = [];
    const purger: Purger = {
      name: LINE_INTEGRATION,
      async purge(before) {
        purges.push(before);
        if (failPurge > 0) {
          failPurge -= 1;
          throw new Error("unreachable");
        }
        return client.purge(before);
      },
    };
    rows = {};
    passes = [];
    const instruments: RetentionInstruments = {
      passed: (o) => passes.push(o),
      rows: (step, n) => {
        rows[step] = (rows[step] ?? 0) + n;
      },
      succeededAt: () => {},
    };
    job = createRetentionJob({
      sql: core.sql,
      config: { ...RETENTION_DEFAULTS, batch: 2 },
      timeZone: TZ,
      purgers: () => [purger],
      instruments,
    });
  });

  afterEach(async () => {
    fake.close();
    resetClock();
    await rm(mediaDir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------ helpers

  /** An image event stored `days` before T, with its file in the fake's media day. */
  async function imageStored(days: number, id: string) {
    clock.set(ago(days));
    const [ref] = await fake.play({
      events: [
        {
          externalId: id,
          chatId: "chat-a",
          chatKind: "group",
          senderId: "s1",
          kind: "image",
          sentAt: ago(days).toISOString(),
        },
      ],
    });
    await core.sql`
      update events set stored_at = ${ago(days).toISOString()}::timestamptz
      where external_id = ${id}`;
    clock.set(T);
    const seq = Number(
      (
        await core.sql<{ seq: string }[]>`
          select seq from events where external_id = ${id}`
      )[0]?.seq,
    );
    return { seq, ref: ref as string };
  }

  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );

  async function seed() {
    const old = await imageStored(366, "old-image");
    const recent = await imageStored(364, "recent-image");
    // Text events: two more old ones, so the batch of 2 repeats.
    for (const [id, days] of [
      ["old-1", 366],
      ["old-2", 400],
      ["recent-1", 364],
    ] as const) {
      await core.sql`
        insert into events (integration, account, external_id, chat_id, chat_kind, sender_id, kind, body, sent_at, stored_at)
        values ('line', '00000000-0000-4000-8000-000000000001', ${id}, 'chat-a', 'group', 's1', 'text', 'hello',
          ${ago(days).toISOString()}::timestamptz, ${ago(days).toISOString()}::timestamptz)`;
    }
    const bot = (
      await core.sql<{ id: string }[]>`
        insert into bots (name, instructions, user_id) values ('keeper', 'x', '00000000-0000-4000-8000-000000000001') returning id`
    )[0]?.id as string;
    const run = async (days: number) =>
      (
        await core.sql<{ id: string }[]>`
          insert into runs (bot_id, origin, status, priority, queued_at, started_at, ended_at,
            instruction, prompt, output, message_count, tokens_in, tokens_out, session_ms, tool_calls, trace_id)
          values (${bot}, 'timer', 'succeeded', 3, ${ago(days).toISOString()}::timestamptz,
            ${ago(days).toISOString()}::timestamptz, ${new Date(ago(days).getTime() + 60_000).toISOString()}::timestamptz,
            'summarize', 'the prompt', 'the output', 4, 100, 20, 5000, 1, 'abc')
          returning id`
      )[0]?.id as string;
    const oldRun = await run(366);
    const newRun = await run(364);
    for (const r of [oldRun, newRun]) {
      await core.sql`
        insert into run_tool_calls (run_id, tool, started_at, duration_ms, outcome, arguments, result)
        values (${r}, 'feed_post', ${T.toISOString()}::timestamptz, 12, 'ok',
          '{"text":"t"}'::jsonb, '{"items":[]}'::jsonb)`;
      await core.sql`
        insert into run_reads (run_id, integration, source, window_from, window_to, event_seqs)
        values (${r}, 'line', 'read', ${ago(400).toISOString()}::timestamptz, ${T.toISOString()}::timestamptz,
          ${[old.seq, recent.seq]}::bigint[])`;
    }
    const request = async (kind: string, days: number) =>
      (
        await core.sql<{ id: string }[]>`
          insert into requests (kind, subject, action, bot_id, run_id, state, before, after, source,
            expires_at, answered_at, created_at)
          values (${kind}, 'event', 'create_event', ${bot}, ${oldRun}, 'done',
            '{"title":"a"}'::jsonb, '{"title":"b"}'::jsonb, '{"text":"quoted"}'::jsonb,
            ${ago(days - 7).toISOString()}::timestamptz, ${ago(days).toISOString()}::timestamptz,
            ${ago(days).toISOString()}::timestamptz)
          returning id`
      )[0]?.id as string;
    const proposal = await request("proposal", 366);
    const confirmation = await request("confirmation", 366);
    const newProposal = await request("proposal", 364);
    await core.sql`
      insert into heartbeats (integration, account, at)
      values ('line', '00000000-0000-4000-8000-000000000001', ${ago(366).toISOString()}::timestamptz), ('line', '00000000-0000-4000-8000-000000000001', ${ago(364).toISOString()}::timestamptz)`;
    await core.sql`
      insert into feed_posts (bot_id, run_id, text, coverage, created_at)
      values (${bot}, ${oldRun}, 'kept', '{}'::jsonb, ${ago(400).toISOString()}::timestamptz)`;
    return { old, recent, oldRun, newRun, proposal, confirmation, newProposal };
  }

  const count = async (table: string, where = "true") =>
    Number(
      (
        await core.sql.unsafe<{ n: string }[]>(
          `select count(*) as n from ${table} where ${where}`,
        )
      )[0]?.n,
    );

  // ------------------------------------------------------------ tests

  it("deletes and empties what is older than 365 days, purges its media day, and keeps the rest", async () => {
    const s = await seed();
    expect(await exists(mediaPath(mediaDir, s.old.ref))).toBe(true);

    expect(await job.check()).toBe("done");

    // Events: the 366- and 400-day ones go, the 364-day ones stay.
    expect(
      (
        await core.sql<{ external_id: string }[]>`
          select external_id from events order by external_id`
      ).map((r) => r.external_id),
    ).toEqual(["recent-1", "recent-image"]);
    expect(rows["events"]).toBe(3);

    // Media: the old day folder is purged by the fake, the newer one kept.
    expect(purges).toEqual([ago(365).toISOString().slice(0, 10)]);
    expect(await exists(mediaPath(mediaDir, s.old.ref))).toBe(false);
    expect(await exists(mediaPath(mediaDir, s.recent.ref))).toBe(true);

    // The old run: content gone, times, counts and outcome kept.
    const [oldRun] = await core.sql<Record<string, unknown>[]>`
      select * from runs where id = ${s.oldRun}`;
    expect(oldRun).toMatchObject({
      instruction: null,
      prompt: null,
      output: null,
      status: "succeeded",
      message_count: 4,
      tokens_in: 100,
      tokens_out: 20,
      session_ms: 5000,
      tool_calls: 1,
      trace_id: "abc",
    });
    expect(oldRun?.["ended_at"]).not.toBeNull();
    expect(oldRun?.["content_emptied_at"]).not.toBeNull();
    const [oldCall] = await core.sql<Record<string, unknown>[]>`
      select * from run_tool_calls where run_id = ${s.oldRun}`;
    expect(oldCall).toMatchObject({
      tool: "feed_post",
      outcome: "ok",
      duration_ms: 12,
      arguments: null,
      result: null,
    });
    // The read keeps its ids and counts.
    expect(await count("run_reads", `run_id = '${s.oldRun}'`)).toBe(1);

    // The newer run is untouched.
    const [newRun] = await core.sql<Record<string, unknown>[]>`
      select prompt, output, instruction, content_emptied_at from runs where id = ${s.newRun}`;
    expect(newRun).toMatchObject({
      prompt: "the prompt",
      output: "the output",
      instruction: "summarize",
      content_emptied_at: null,
    });
    expect(
      await count(
        "run_tool_calls",
        `run_id = '${s.newRun}' and arguments is not null`,
      ),
    ).toBe(1);

    // Requests: content gone, state and times kept.
    for (const id of [s.proposal, s.confirmation]) {
      const [r] = await core.sql<Record<string, unknown>[]>`
        select * from requests where id = ${id}`;
      expect(r).toMatchObject({
        before: null,
        after: null,
        source: null,
        state: "done",
        action: "create_event",
      });
      expect(r?.["answered_at"]).not.toBeNull();
      expect(r?.["created_at"]).not.toBeNull();
      expect(r?.["content_emptied_at"]).not.toBeNull();
    }
    const [newer] = await core.sql<Record<string, unknown>[]>`
      select after from requests where id = ${s.newProposal}`;
    expect(newer?.["after"]).toEqual({ title: "b" });

    // Heartbeats: the old one goes.
    expect(await count("heartbeats")).toBe(1);
    expect(await count("heartbeats", `at < '${ago(365).toISOString()}'`)).toBe(
      0,
    );

    // Not touched: feed posts.
    expect(await count("feed_posts")).toBe(1);

    expect((await readLastDay(core.sql))?.day).toBe("2026-11-19");
    expect(passes).toEqual(["done"]);
  });

  it("does nothing on a second check the same day", async () => {
    await seed();
    expect(await job.check()).toBe("done");
    // Another old row appears; the same day's checks leave it.
    await core.sql`
      insert into heartbeats (integration, account, at) values ('line', '00000000-0000-4000-8000-000000000001', ${ago(500).toISOString()}::timestamptz)`;
    clock.advance(RETENTION_CHECK_MS);
    expect(await job.check()).toBe("skipped");
    clock.set(new Date("2026-11-19T23:55:00+07:00"));
    expect(await job.check()).toBe("skipped");
    expect(await count("heartbeats")).toBe(2);
    expect(passes).toEqual(["done"]);
    expect(purges).toHaveLength(1);
  });

  it("does not run before 03:30 platform time", async () => {
    await seed();
    clock.set(new Date("2026-11-19T03:20:00+07:00"));
    expect(await job.check()).toBe("skipped");
    expect(await count("heartbeats")).toBe(2);
  });

  it("leaves the day unfinished when the purge fails, and tries again 10 minutes later", async () => {
    const s = await seed();
    failPurge = 1;
    expect(await job.check()).toBe("failed");
    expect(await readLastDay(core.sql)).toBeUndefined();
    // The events step ran; the steps after the purge did not.
    expect(await count("events", "external_id like 'old%'")).toBe(0);
    expect(await exists(mediaPath(mediaDir, s.old.ref))).toBe(true);
    expect(await count("heartbeats")).toBe(2);

    clock.advance(RETENTION_CHECK_MS);
    expect(await job.check()).toBe("done");
    expect(purges).toHaveLength(2);
    expect(await exists(mediaPath(mediaDir, s.old.ref))).toBe(false);
    expect(await count("heartbeats")).toBe(1);
    expect(passes).toEqual(["failed", "done"]);
    expect((await readLastDay(core.sql))?.day).toBe("2026-11-19");
  });
});
