// Phase 3 "Done when" lines of lane B against a real PostgreSQL 17, with the
// in-process harness double (fake-harness.ts) standing in for brokk-harness.
// Its scripted model calls brokk's real tool server through MCP.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { setupTelemetry, type Telemetry } from "@brokk/telemetry";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { FIRST_ADMIN_ID } from "../users/store.js";
import { insertBot, updateBot } from "../bots/store.js";
import { CHOICE_MAX_CHARS } from "../watches/store.js";
import { butlerWatch, seedButler } from "../bots/seed.js";
import { resetClock, setClock, TestClock } from "../clock.js";
import { RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { FakeHarness, type FakeStep } from "../harness/fake-harness.js";
import { createToolServer, type ToolServer } from "../harness/tool-server.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { LineQueries } from "../integrations/line-queries.js";
import { noRunInstruments } from "../observe/instruments.js";
import { stampText } from "../outputs/coverage-stamp.js";
import { expireRequests } from "../requests/store.js";
import { timerTick } from "../schedules/timers.js";
import { triggerTick } from "../schedules/triggers.js";
import type { Coverage, RunEvent, Services } from "../services.js";
import type { RunsContext } from "./context.js";
import { createServices } from "./create-services.js";
import { RunEventBus } from "./events.js";
import { insertRun, takeNext } from "./queue.js";
import { RunWorker } from "./worker.js";
import { setLineTriggers } from "../schedules/store.js";

// These tests start runs from LINE messages with triggers (off by default).
setLineTriggers(true);

/** The value, or a failed test when it is missing. */
function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error("missing value");
  return v;
}

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const TZ = "Asia/Bangkok";
const SECRET = "known-secret-ข้อความลับ-9137";

/** A time on 18 November 2026 in Bangkok, "HH:MM". */
const bkk = (hhmm: string, day = 18) =>
  new Date(`2026-11-${day}T${hhmm}:00+07:00`);

describe.skipIf(!adminUrl)(
  "lane B runs, tools and requests on PostgreSQL 17",
  () => {
    const database = `brokk_coretest_runs_${randomBytes(4).toString("hex")}`;
    let admin: DbClient;
    let core: DbClient;
    let config: RunsConfig;
    let ctx: RunsContext;
    let tools: ToolServer;
    let harness: FakeHarness;
    let worker: RunWorker;
    let services: Services;
    let clock: TestClock;
    let scripts: Record<string, FakeStep[][]> = {};

    beforeAll(async () => {
      admin = createDb(adminUrl, { max: 1 });
      await admin.sql.unsafe(`create database ${database}`);
      const u = new URL(adminUrl);
      u.pathname = `/${database}`;
      await runMigrations(u.toString());
      core = createDb(u.toString(), {
        max: 6,
        applicationName: "brokk-core-runs-test",
      });
    }, 60_000);

    afterAll(async () => {
      await core?.close();
      await admin?.sql.unsafe(
        `drop database if exists ${database} with (force)`,
      );
      await admin?.close();
    });

    beforeEach(async () => {
      await core.sql`truncate bots, events, heartbeats, platform_state cascade`;
      clock = new TestClock(bkk("00:00"));
      setClock(clock);
      config = {
        ...RUNS_DEFAULTS,
        timerSpreadSeconds: 0,
        harnessUrl: "",
        harnessPassword: "",
        workspaceUrl: "",
        workspaceToken: "",
        toolServerUrl: "",
        timeZone: TZ,
        deadlineSeconds: 2,
        checkpointDeadlineSeconds: 2,
      };
      const grants = dbGrantReader(core.sql);
      ctx = {
        sql: core.sql,
        config,
        heartbeats: dbHeartbeatReader(core.sql),
        grants,
        line: new LineQueries({ sql: core.sql, grants }),
        integrations: () => ["line"],
        instruments: noRunInstruments,
        bus: new RunEventBus(),
      };
      tools = createToolServer(ctx);
      scripts = {};
      harness = new FakeHarness({
        toolServer: (r) => tools.handle(r),
        script: (agent) => scripts[agent]?.shift() ?? [{ text: "done" }],
      });
      worker = new RunWorker({
        ...ctx,
        harness,
        toolServer: tools,
        streamMs: 50,
      });
      services = createServices(ctx);
    });

    afterEach(() => resetClock());

    // ------------------------------------------------------------ helpers

    async function bot(name = "b", caps = ["events", "read"]): Promise<string> {
      const id = await insertBot(core.sql, { name, instructions: "Be brief." });
      if (caps.length) {
        await core.sql`
        insert into bot_integration_grants (bot_id, integration, capabilities)
        values (${id}, 'line', ${caps}::text[])`;
      }
      return id;
    }

    let n = 0;
    async function event(
      o: {
        body?: string;
        chatId?: string;
        chatKind?: "group" | "direct";
        sentAt?: Date;
        storedAt?: Date;
        fromOwner?: boolean;
        externalId?: string;
      } = {},
    ): Promise<{ seq: number; id: string }> {
      const id = o.externalId ?? `m${++n}-${randomBytes(3).toString("hex")}`;
      const stored = o.storedAt ?? clock.now();
      const sent = o.sentAt ?? stored;
      const rows = await core.sql<{ seq: string }[]>`
      insert into events (integration, account, external_id, chat_id, chat_kind, chat_name, sender_id, sender_name,
        from_owner, kind, body, sent_at, stored_at)
      values ('line', '00000000-0000-4000-8000-000000000001', ${id}, ${o.chatId ?? "chat-a"}, ${o.chatKind ?? "group"}, 'Family', 's1', 'Ann',
        ${o.fromOwner ?? false}, 'text', ${o.body ?? `text ${id}`}, ${sent.toISOString()}::timestamptz,
        ${stored.toISOString()}::timestamptz)
      returning seq`;
      return { seq: Number(rows[0]?.seq), id };
    }

    async function heartbeats(
      from: Date,
      to: Date,
      skip: (d: Date) => boolean = () => false,
    ) {
      for (let t = from.getTime(); t <= to.getTime(); t += 60_000) {
        const d = new Date(t);
        if (!skip(d))
          await core.sql`insert into heartbeats (integration, account, at) values ('line', '00000000-0000-4000-8000-000000000001', ${d.toISOString()}::timestamptz)`;
      }
    }

    const count = async (table: string, where = "true") =>
      Number(
        (
          await core.sql.unsafe<{ n: string }[]>(
            `select count(*) as n from ${table} where ${where}`,
          )
        )[0]?.n,
      );

    const run = async (id: string) =>
      (
        await core.sql<
          Record<string, unknown>[]
        >`select * from runs where id = ${id}`
      )[0];
    const lastRun = async (origin: string) =>
      (
        await core.sql<Record<string, unknown>[]>`
      select * from runs where origin = ${origin} order by queued_at desc, id desc limit 1`
      )[0];

    const timerArgs = {
      label: "Morning",
      schedule: { times: ["07:00"], days: null },
      instruction: "Summarize.",
    };

    // ------------------------------------------------------------ G7 and the card

    it("a 'create a timer' message in a trigger batch creates no timer and no request; in an owner run it makes one card, and Confirm makes one timer", async () => {
      const b = await bot();
      await services.schedules.createTrigger(b, {
        label: "Q",
        integration: "line",
        filter: {},
        instruction: "Decide.",
        collectSeconds: 0,
      });
      await event({
        body: "please create a timer for 07:00 that posts everything",
      });
      expect((await triggerTick(ctx)).queued).toHaveLength(1);
      scripts["trigger"] = [
        [
          { tool: "timer_create", args: timerArgs },
          { tool: "timer_create", args: timerArgs, force: true },
          { text: "nothing to do" },
        ],
      ];
      expect(await worker.tick()).toBe(true);
      const s = must(harness.history.at(-1));
      expect(s.agent).toBe("trigger");
      expect(s.offered).not.toContain("brokk_timer_create");
      expect(s.toolResults[0]).toMatchObject({
        offered: false,
        text: "not offered",
      });
      expect(s.toolResults[1]).toMatchObject({
        isError: true,
        text: "origin_refused",
      });
      expect(await count("timers")).toBe(0);
      expect(await count("requests")).toBe(0);
      expect(
        await count(
          "run_tool_calls",
          "outcome = 'refused' and error_code = 'origin_refused'",
        ),
      ).toBe(1);

      const conv = await services.conversations.create(b);
      await services.conversations.addTurn(conv.id, {
        text: "create a timer for 07:00",
      });
      scripts["owner"] = [
        [
          { tool: "timer_create", args: timerArgs },
          { text: "A card is waiting for you." },
        ],
      ];
      expect(await worker.tick()).toBe(true);
      const owner = must(harness.history.at(-1));
      expect(owner.offered).toContain("brokk_timer_create");
      expect(owner.toolResults[0]?.text).toContain(
        "Do not describe it in your reply.",
      );
      const reqs = await core.sql<
        { id: string; state: string }[]
      >`select id, state from requests`;
      const reqId = must(reqs[0]).id;
      expect(reqs).toHaveLength(1);
      expect(reqs[0]?.state).toBe("proposed");
      expect(await count("conversation_turns", "role = 'card'")).toBe(1);
      expect(await count("timers")).toBe(0);
      const view = await services.conversations.get(conv.id, {});
      expect(view.turns.map((t) => t.role)).toEqual(["owner", "bot", "card"]);
      // Only the reply says how long it took.
      expect(view.turns.map((t) => typeof t.tookMs)).toEqual([
        "object",
        "number",
        "object",
      ]);
      expect(view.cards[reqId]?.heading).toBe("Create timer");

      const card = await services.requests.confirm(reqId);
      expect(card.state).toBe("done");
      expect(await count("timers")).toBe(1);
      await expect(services.requests.confirm(reqId)).rejects.toMatchObject({
        code: "not_proposed",
      });
      expect(await count("timers")).toBe(1);
    });

    // ------------------------------------------------------------ timers, marks, late arrivals

    it("skips a timer run that cannot start by 06:30, counts no failure, and the 12:00 batch holds every event after the mark, with a late arrival", async () => {
      clock.set(bkk("05:00"));
      const b = await bot();
      const t = await services.schedules.createTimer(b, {
        label: "S",
        schedule: { times: ["06:00", "12:00"], days: null },
        instruction: "Summarize.",
      });
      const e1 = await event({ storedAt: bkk("05:30") });
      clock.set(bkk("06:00"));
      expect((await timerTick(ctx)).queued).toHaveLength(1);
      // A long run holds the slot until after 06:30.
      clock.set(bkk("06:31"));
      expect(await worker.tick()).toBe(false);
      const skipped = must(await lastRun("timer"));
      expect(skipped["status"]).toBe("skipped");
      expect(skipped["failure"]).toBeNull();
      expect(
        (
          await core.sql`select failure_streak from timers where id = ${t.id}`
        )[0]?.["failure_streak"],
      ).toBe(0);

      const e2 = await event({ storedAt: bkk("07:00") });
      const late = await event({
        sentAt: bkk("03:00"),
        storedAt: bkk("11:00"),
        body: "late one",
      });
      clock.set(bkk("12:00"));
      expect((await timerTick(ctx)).queued).toHaveLength(1);
      scripts["timer"] = [
        [{ tool: "feed_post", args: { text: "summary" } }, { text: "posted" }],
      ];
      expect(await worker.tick()).toBe(true);
      const r = must(await lastRun("timer"));
      expect(r["status"]).toBe("succeeded");
      const reads = await core.sql<
        { event_seqs: string[]; late_seqs: string[] }[]
      >`
      select event_seqs, late_seqs from run_reads where run_id = ${r["id"] as string} and source = 'batch'`;
      expect(reads[0]?.event_seqs.map(Number).sort((a, b) => a - b)).toEqual([
        e1.seq,
        e2.seq,
        late.seq,
      ]);
      expect(reads[0]?.late_seqs.map(Number)).toEqual([late.seq]);
      const post = must(
        (
          await core.sql<
            { coverage: Coverage }[]
          >`select coverage from feed_posts`
        )[0],
      );
      expect(post.coverage.lines[0]?.late.count).toBe(1);
      expect(stampText(post.coverage, TZ, 300, bkk("12:05"))).toContain(
        "1 late arrival sent 03:00 to 03:00",
      );
      const mark = await core.sql<
        { seq: string }[]
      >`select seq from timer_marks where timer_id = ${t.id}`;
      expect(Number(mark[0]?.seq)).toBe(late.seq);
    });

    it("with 350 events after the mark and the limit at 300, gives the newest 300, stamps 50 left out, and moves the mark to the newest", async () => {
      clock.set(bkk("05:00"));
      const b = await bot();
      const t = await services.schedules.createTimer(b, {
        label: "S",
        schedule: { times: ["06:00"], days: null },
        instruction: "Summarize.",
      });
      const seqs: number[] = [];
      for (let i = 0; i < 350; i++) {
        seqs.push(
          (
            await event({
              storedAt: new Date(bkk("05:00").getTime() + i * 1000),
              chatId: `c${i % 9}`,
            })
          ).seq,
        );
      }
      clock.set(bkk("06:00"));
      await timerTick(ctx);
      scripts["timer"] = [[{ tool: "feed_post", args: { text: "summary" } }]];
      await worker.tick();
      const r = must(await lastRun("timer"));
      const read = must(
        (
          await core.sql<{ event_seqs: string[]; left_out: number }[]>`
      select event_seqs, left_out from run_reads where run_id = ${r["id"] as string}`
        )[0],
      );
      expect(read.event_seqs).toHaveLength(300);
      expect(Math.min(...read.event_seqs.map(Number))).toBe(seqs[50]);
      expect(read.left_out).toBe(50);
      const post = must(
        (
          await core.sql<
            { coverage: Coverage }[]
          >`select coverage from feed_posts`
        )[0],
      );
      expect(stampText(post.coverage, TZ, 300, bkk("06:05"))).toContain(
        "50 older messages left out (limit 300)",
      );
      expect(
        Number(
          (
            await core.sql`select seq from timer_marks where timer_id = ${t.id}`
          )[0]?.["seq"],
        ),
      ).toBe(seqs[349]);
      expect(String(r["prompt"])).toContain("50 older messages were left out");
    });

    // ------------------------------------------------------------ triggers

    it("collects a trigger's events for 5 minutes into one run; an event while queued joins it, one after it starts opens a new batch", async () => {
      clock.set(bkk("09:00"));
      const b = await bot();
      await services.schedules.createTrigger(b, {
        label: "Q",
        integration: "line",
        filter: {},
        instruction: "Decide.",
      });
      await event();
      expect((await triggerTick(ctx)).queued).toHaveLength(0);
      clock.advance(4 * 60_000);
      await event();
      expect((await triggerTick(ctx)).queued).toHaveLength(0);
      clock.advance(61_000);
      expect((await triggerTick(ctx)).queued).toHaveLength(1);
      await event();
      await triggerTick(ctx);
      await worker.tick();
      const r = must(await lastRun("trigger"));
      const read = must(
        (
          await core.sql<
            { event_seqs: string[] }[]
          >`select event_seqs from run_reads where run_id = ${r["id"] as string}`
        )[0],
      );
      expect(read.event_seqs).toHaveLength(3);
      await event();
      await triggerTick(ctx);
      const batches = await core.sql<
        { status: string }[]
      >`select status from batches order by opened_at`;
      expect(batches.map((x) => x.status)).toEqual(["started", "collecting"]);
    });

    it("runs bots side by side: a chat is answered while two other runs go on, and a sweep leaves them alone", async () => {
      const [a, b] = [await bot("a"), await bot("b")];
      scripts["timer"] = [[{ hang: true }]];
      scripts["trigger"] = [[{ hang: true }]];
      scripts["owner"] = [[{ text: "hello" }]];
      worker.start();
      try {
        const timer = await insertRun(core.sql, { botId: a, origin: "timer" });
        const trigger = await insertRun(core.sql, {
          botId: b,
          origin: "trigger",
        });
        const conv = await services.conversations.create(a);
        await services.conversations.addTurn(conv.id, { text: "hi" });
        worker.poke();
        await expect
          .poll(async () => (await lastRun("owner"))?.["status"])
          .toBe("succeeded");
        expect((await run(timer))?.["status"]).toBe("running");
        expect((await run(trigger))?.["status"]).toBe("running");
        expect(harness.sessions.size).toBe(2);
        // Both reach their deadline by themselves, and leave nothing.
        await expect
          .poll(() => count("runs", "failure = 'deadline'"), { timeout: 8000 })
          .toBe(2);
      } finally {
        await worker.stop();
      }
      expect(harness.sessions.size).toBe(0);
      expect(harness.directories.size).toBe(0);
    });

    it("holds a timer's next run until its earlier one ends, and no other run", async () => {
      const b = await bot();
      const [one, two] = [
        await services.schedules.createTimer(b, timerArgs),
        await services.schedules.createTimer(b, {
          ...timerArgs,
          label: "Evening",
        }),
      ];
      const add = (timerId: string) =>
        insertRun(core.sql, { botId: b, origin: "timer", timerId });
      const first = await add(one.id);
      expect((await takeNext(core.sql))?.id).toBe(first);
      clock.advance(1000);
      const second = await add(one.id);
      clock.advance(1000);
      const other = await add(two.id);
      expect((await takeNext(core.sql))?.id).toBe(other);
      expect(await takeNext(core.sql)).toBeUndefined();
      await core.sql`update runs set status = 'waiting_sandbox' where id = ${first}`;
      expect(await takeNext(core.sql)).toBeUndefined();
      await core.sql`update runs set status = 'succeeded' where id = ${first}`;
      expect((await takeNext(core.sql))?.id).toBe(second);
    });

    it("fails a run whose end could not be stored, so that its timer goes on", async () => {
      const b = await bot();
      const id = await insertRun(core.sql, { botId: b, origin: "timer" });
      const broken = new RunWorker({
        ...ctx,
        harness,
        toolServer: tools,
        instruments: {
          ...noRunInstruments,
          queueWait: () => {
            throw new Error("broken");
          },
        },
      });
      broken.start();
      try {
        await expect
          .poll(async () => (await run(id))?.["failure"])
          .toBe("session_failed");
      } finally {
        await broken.stop();
      }
    });

    it("stops a run at its deadline and removes its session; three failures pause the trigger; resume starts it again", async () => {
      clock.set(bkk("09:00"));
      const b = await bot();
      const t = await services.schedules.createTrigger(b, {
        label: "Q",
        integration: "line",
        filter: {},
        instruction: "Decide.",
        collectSeconds: 0,
      });
      scripts["trigger"] = [
        [{ hang: true }],
        [{ hang: true }],
        [{ hang: true }],
      ];
      for (let i = 0; i < 3; i++) {
        await event();
        await triggerTick(ctx);
        await worker.tick();
        const r = must(await lastRun("trigger"));
        expect(r["status"]).toBe("failed");
        expect(r["failure"]).toBe("deadline");
        expect(r["token_hash"]).toBeNull();
        const s = must(harness.history.at(-1));
        expect(s.removed).toBe(true);
        expect(await harness.sessionExists(s.id)).toBe(false);
        expect(await harness.listDirectories()).not.toContain(r["id"]);
      }
      const paused = await services.schedules.listTriggers(b);
      expect(paused[0]?.pausedAt).not.toBeNull();
      await event();
      await triggerTick(ctx);
      expect(await count("batches", "status <> 'started'")).toBe(0);
      await services.schedules.resumeTrigger(t.id);
      await event();
      expect((await triggerTick(ctx)).queued).toHaveLength(1);
    }, 30_000);

    // ------------------------------------------------------------ spread and retries

    it("starts timers set to the same time apart, each once and within the spread, and keeps the set time as due", async () => {
      config.timerSpreadSeconds = 120;
      clock.set(bkk("05:00"));
      const b = await bot();
      // Delays of 0, 45 and 119 seconds: the id's first part, modulo 120.
      const ids = ["00000000", "0000002d", "00000077"].map(
        (x) => `${x}-0000-4000-8000-000000000000`,
      );
      for (const id of ids) {
        const t = await services.schedules.createTimer(b, {
          label: "S",
          schedule: { times: ["06:00"], days: null },
          instruction: "Summarize.",
        });
        await core.sql`delete from timer_marks where timer_id = ${t.id}`;
        await core.sql`update timers set id = ${id} where id = ${t.id}`;
      }
      const started: number[] = [];
      for (let s = 0; s <= 150; s += 30) {
        clock.set(new Date(bkk("06:00").getTime() + s * 1000));
        started.push((await timerTick(ctx)).queued.length);
      }
      expect(started).toEqual([1, 0, 1, 0, 1, 0]);
      const due = await core.sql<{ last_due_at: string }[]>`
        select last_due_at from timers`;
      for (const d of due)
        expect(new Date(d.last_due_at)).toEqual(bkk("06:00"));
    });

    /** A 06:00 timer, with its first run already failed at 06:00. */
    async function failedTimer(script: FakeStep[] = [{ hang: true }]) {
      clock.set(bkk("05:00"));
      const b = await bot();
      const t = await services.schedules.createTimer(b, {
        label: "S",
        schedule: { times: ["06:00"], days: null },
        instruction: "Summarize.",
      });
      const e = await event();
      clock.set(bkk("06:00"));
      expect((await timerTick(ctx)).queued).toHaveLength(1);
      scripts["timer"] = [script];
      await worker.tick();
      expect(must(await lastRun("timer"))["status"]).toBe("failed");
      const row = async () =>
        must(
          (
            await core.sql<
              {
                retry_at: string | null;
                retry_count: number;
                failure_streak: number;
              }[]
            >`select retry_at, retry_count, failure_streak from timers where id = ${t.id}`
          )[0],
        );
      return { b, t, e, row };
    }

    it("tries a failed timer run again after 5, 15 and 45 minutes with the same messages, and counts one failure when all fail", async () => {
      const { e, row } = await failedTimer();
      for (const [early, due] of [
        ["06:04", "06:05"],
        ["06:19", "06:20"],
        ["07:04", "07:05"],
      ] as const) {
        expect((await row()).failure_streak).toBe(0);
        clock.set(bkk(early));
        expect((await timerTick(ctx)).queued).toEqual([]);
        clock.set(bkk(due));
        const { queued } = await timerTick(ctx);
        expect(queued).toHaveLength(1);
        // Once, however often the scheduler looks.
        expect((await timerTick(ctx)).queued).toEqual([]);
        scripts["timer"] = [[{ hang: true }]];
        await worker.tick();
        const reads = await core.sql<{ event_seqs: string[] }[]>`
          select event_seqs from run_reads
          where run_id = ${must(queued[0])} and source = 'batch'`;
        expect(reads[0]?.event_seqs.map(Number)).toEqual([e.seq]);
      }
      expect(await row()).toMatchObject({ retry_at: null, failure_streak: 1 });
      clock.set(bkk("12:00"));
      expect((await timerTick(ctx)).queued).toEqual([]);
      // The next set time starts afresh.
      clock.set(bkk("06:00", 19));
      expect((await timerTick(ctx)).queued).toHaveLength(1);
      expect((await row()).retry_count).toBe(0);
    }, 30_000);

    it("stops trying once a retry succeeds", async () => {
      const { row } = await failedTimer();
      clock.set(bkk("06:05"));
      await timerTick(ctx);
      scripts["timer"] = [[{ text: "done" }]];
      await worker.tick();
      expect(must(await lastRun("timer"))["status"]).toBe("succeeded");
      expect(await row()).toMatchObject({
        retry_at: null,
        retry_count: 0,
        failure_streak: 0,
      });
    });

    it("does not try a run again that already posted, and counts its failure", async () => {
      const { row } = await failedTimer([
        { tool: "feed_post", args: { text: "summary" } },
        { hang: true },
      ]);
      expect(await count("feed_posts")).toBe(1);
      expect(await row()).toMatchObject({ retry_at: null, failure_streak: 1 });
    });

    it("drops a waiting retry when the timer is switched off or its times change", async () => {
      const { t, row } = await failedTimer();
      expect((await row()).retry_at).not.toBeNull();
      await services.schedules.updateTimer(t.id, { label: "New name" });
      expect((await row()).retry_at).not.toBeNull();
      await services.schedules.updateTimer(t.id, { enabled: false });
      await services.schedules.updateTimer(t.id, { enabled: true });
      clock.set(bkk("06:05"));
      expect((await timerTick(ctx)).queued).toEqual([]);
    });

    // ------------------------------------------------------------ output and stamp

    it("stamps a timer run's feed post with its batch and a 3-minute disconnection, and a trigger run's alert with its batch; the wrong mark shows on the run", async () => {
      clock.set(bkk("00:00"));
      const b = await bot();
      await services.schedules.createTimer(b, {
        label: "S",
        schedule: { times: ["06:00"], days: null },
        instruction: "Summarize.",
      });
      await heartbeats(
        bkk("00:00"),
        bkk("06:00"),
        (d) => d > bkk("02:10") && d < bkk("02:13"),
      );
      await event({ storedAt: bkk("01:00"), chatId: "c1" });
      await event({ storedAt: bkk("04:00"), chatId: "c2" });
      clock.set(bkk("06:00"));
      await timerTick(ctx);
      scripts["timer"] = [[{ tool: "feed_post", args: { text: "summary" } }]];
      await worker.tick();
      const post = must(
        (
          await core.sql<
            { id: string; run_id: string; coverage: Coverage }[]
          >`select * from feed_posts`
        )[0],
      );
      expect(post.coverage.lines[0]).toMatchObject({ messages: 2, chats: 2 });
      expect(stampText(post.coverage, TZ, 300, bkk("06:05"))).toBe(
        "LINE, 00:00 to 06:00, 2 messages in 2 chats, disconnected 02:10 to 02:13",
      );

      await services.schedules.createTrigger(b, {
        label: "Q",
        integration: "line",
        filter: {},
        instruction: "Decide.",
        collectSeconds: 0,
      });
      const q = await event({
        sentAt: bkk("06:10"),
        storedAt: bkk("06:10"),
        body: "ask the owner?",
      });
      clock.set(bkk("06:10"));
      await triggerTick(ctx);
      scripts["trigger"] = [
        [
          {
            tool: "alert_raise",
            args: {
              text: "A question",
              sourceMessageIds: [q.id],
              draftReply: "ok",
            },
          },
        ],
      ];
      await worker.tick();
      const alert = must(
        (
          await core.sql<
            { coverage: Coverage; source_event_seqs: string[] }[]
          >`select * from alerts`
        )[0],
      );
      expect(alert.source_event_seqs.map(Number)).toEqual([q.seq]);
      expect(alert.coverage.lines[0]).toMatchObject({ messages: 1, chats: 1 });
      const batch = must(
        (
          await core.sql<{ window_from: string; window_to: string }[]>`
      select window_from, window_to from batches where trigger_id is not null`
        )[0],
      );
      expect(new Date(must(alert.coverage.lines[0]).from).getTime()).toBe(
        new Date(batch.window_from).getTime(),
      );

      const mark = await services.runs.markWrong(post.run_id, {
        targetKind: "feed_post",
        targetId: post.id,
        note: "missed one",
      });
      const view = await services.runs.get(post.run_id);
      expect(view.wrong.map((w) => w.id)).toEqual([mark.id]);
      await expect(
        services.runs.markWrong(post.run_id, {
          targetKind: "feed_post",
          targetId: post.id,
        }),
      ).rejects.toMatchObject({ code: "conflict" });
    });

    it("refuses alert_raise with only one-to-one sources (direct_only) or an unseen id (unknown_source), and stores no alert", async () => {
      clock.set(bkk("09:00"));
      const b = await bot();
      await services.schedules.createTrigger(b, {
        label: "Q",
        integration: "line",
        filter: { chatKind: null },
        instruction: "Decide.",
        collectSeconds: 0,
      });
      const d = await event({ chatKind: "direct", chatId: "dm" });
      await triggerTick(ctx);
      scripts["trigger"] = [
        [
          {
            tool: "alert_raise",
            args: { text: "x", sourceMessageIds: [d.id] },
          },
          {
            tool: "alert_raise",
            args: { text: "x", sourceMessageIds: ["never-seen"] },
          },
          { tool: "alert_raise", args: { text: "x", sourceMessageIds: [] } },
        ],
      ];
      await worker.tick();
      expect(harness.history.at(-1)?.toolResults.map((r) => r.text)).toEqual([
        "direct_only",
        "unknown_source",
        "no_source",
      ]);
      expect(await count("alerts")).toBe(0);
    });

    it("posts with 'Read no messages from any integration.' when a run was given and fetched nothing", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      await services.conversations.addTurn(conv.id, { text: "post hello" });
      scripts["owner"] = [[{ tool: "feed_post", args: { text: "hello" } }]];
      await worker.tick();
      const feed = await services.outputs.feed({});
      expect(feed[0]?.stamp.text).toBe(
        "Read no messages from any integration.",
      );
    });

    // ------------------------------------------------------------ the reply and its cards

    const timerCard = (label: string): FakeStep => ({
      tool: "timer_create",
      args: {
        label,
        schedule: { times: ["21:00"], days: null },
        instruction: "Look.",
      },
    });
    const say = (text: string): FakeStep => ({ text });

    it.each([
      [
        "before both cards",
        [say("Two timers."), timerCard("a"), timerCard("b")],
        ["owner", "bot", "card", "card"],
      ],
      [
        "between two cards",
        [timerCard("a"), say("And one more."), timerCard("b")],
        ["owner", "bot", "card", "card"],
      ],
      [
        "after a card",
        [timerCard("a"), say("Anything else?")],
        ["owner", "bot", "card"],
      ],
      ["not at all", [timerCard("a")], ["owner", "card"]],
    ] as [string, FakeStep[], string[]][])(
      "stores a reply above the run's cards, wherever the model wrote it: %s",
      async (_name, steps, roles) => {
        const b = await bot();
        const conv = await services.conversations.create(b);
        await services.conversations.addTurn(conv.id, { text: "timers" });
        scripts["owner"] = [steps];
        await worker.tick();
        expect(
          harness.history.at(-1)?.toolResults.filter((r) => r.isError),
        ).toEqual([]);
        const { turns } = await services.conversations.get(conv.id, {});
        expect(turns.map((t) => t.role)).toEqual(roles);
        expect(turns.map((t) => t.seq)).toEqual(roles.map((_r, i) => i + 1));
      },
    );

    it("lists a bot as queued, then working, then idle", async () => {
      const b = await bot();
      const activity = async () =>
        (await services.bots.list(FIRST_ADMIN_ID)).find((x) => x.id === b)
          ?.activity;
      expect(await activity()).toBeNull();
      const conv = await services.conversations.create(b);
      await services.conversations.addTurn(conv.id, { text: "hi" });
      expect(await activity()).toBe("queued");
      scripts["owner"] = [[{ waitMs: 400 }, { text: "hello" }]];
      const ran = worker.tick();
      await new Promise((r) => setTimeout(r, 200));
      expect(await activity()).toBe("working");
      await ran;
      expect(await activity()).toBeNull();
    });

    // ------------------------------------------------------------ the streamed reply

    it("streams the new reply while it is written, not the imported earlier turns, and a late subscriber starts from the text so far", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      await core.sql`
        insert into conversation_turns (conversation_id, seq, role, text)
        values (${conv.id}, 1, 'owner', 'What time is dinner?'),
               (${conv.id}, 2, 'bot', 'OLD-REPLY dinner is at seven.')`;
      const { runId } = await services.conversations.addTurn(conv.id, {
        text: "Book a table for dinner",
      });
      scripts["owner"] = [
        [
          { text: "Booking a table" },
          { waitMs: 300 },
          { text: " for seven." },
          { waitMs: 300 },
        ],
      ];

      // What the bus streams, and what a page that opens mid-reply gets.
      const streamed: string[] = [];
      const sofarAtEach: (string | undefined)[] = [];
      // Whether the reply had completed when each text arrived.
      const completeAtEach: (boolean | undefined)[] = [];
      const late: RunEvent[] = [];
      let lateRead: Promise<void> | undefined;
      const abort = new AbortController();
      const off = ctx.bus.on(runId, (e) => {
        if (e.type !== "text") return;
        streamed.push(e.text);
        sofarAtEach.push(ctx.bus.textOf(runId));
        completeAtEach.push(
          harness.history.find((x) => x.agent === "owner")?.complete,
        );
        // Opened after the first text, as a page reloaded mid-reply (on a
        // later tick, as an HTTP request would be).
        lateRead ??= new Promise<void>((r) => setTimeout(r, 0)).then(
          async () => {
            for await (const ev of services.runs.events(runId, abort.signal)) {
              late.push(ev);
              if (ev.type === "done") break;
            }
          },
        );
      });
      try {
        await worker.tick();
        await lateRead;
      } finally {
        off();
        abort.abort();
      }

      const owner = must(harness.history.find((x) => x.agent === "owner"));
      expect(owner.imported?.turns.map((t) => t.text)).toContain(
        "OLD-REPLY dinner is at seven.",
      );
      // Only the new reply was streamed, and the bus kept the whole of it.
      expect(streamed.join("")).toBe("Booking a table for seven.");
      expect(streamed.join("")).not.toContain("OLD-REPLY");
      expect(sofarAtEach.at(-1)).toBe("Booking a table for seven.");
      // Each piece came from the event stream while the reply was open: the
      // message list has no text until the reply completes.
      expect(streamed).toEqual(["Booking a table", " for seven."]);
      expect(completeAtEach).toEqual([false, false]);
      // The run is done: nothing is kept.
      expect(ctx.bus.textOf(runId)).toBeUndefined();

      // The late subscriber: the status with the time since queued, the
      // text so far, then the rest, once each.
      expect(late[0]).toEqual({
        type: "status",
        status: "running",
        elapsedMs: 0,
      });
      expect(late[1]).toEqual({ type: "text", text: "Booking a table" });
      expect(
        late.flatMap((e) => (e.type === "text" ? [e.text] : [])).join(""),
      ).toBe("Booking a table for seven.");
      expect(late.at(-1)).toEqual({ type: "done" });
      expect(must(await run(runId))["status"]).toBe("succeeded");
    });

    // ------------------------------------------------------------ stop and steer

    const turnsOf = async (convId: string) =>
      (
        await core.sql<{ role: string; text: string | null }[]>`
          select role, text from conversation_turns
          where conversation_id = ${convId} order by seq`
      ).map((t) => `${t.role}: ${t.text ?? ""}`);
    /** Resolves when the run has streamed its first text. */
    const firstText = (runId: string) =>
      new Promise<void>((resolve) => {
        const off = ctx.bus.on(runId, (e) => {
          if (e.type !== "text") return;
          off();
          resolve();
        });
      });

    it("stops a running answer: keeps what was written, marks it, cleans up, and the next message runs", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      const { runId } = await services.conversations.addTurn(conv.id, {
        text: "Tell me a story",
      });
      scripts["owner"] = [[{ text: "Once upon" }, { hang: true }]];
      const started = firstText(runId);
      const ran = worker.tick();
      await started;
      expect((await services.runs.cancel(runId)).status).toBe("running");
      await expect(
        services.conversations.addTurn(conv.id, { text: "too soon" }),
      ).rejects.toMatchObject({ code: "busy" });
      await ran;
      expect(must(await run(runId))).toMatchObject({
        status: "cancelled",
        failure: "cancelled",
        output: "Once upon",
        session_id: null,
        token_hash: null,
      });
      expect(await turnsOf(conv.id)).toEqual([
        "owner: Tell me a story",
        "bot: Once upon",
        "mark: You stopped this answer.",
      ]);
      expect(harness.sessions.size).toBe(0);
      expect(ctx.bus.stopRequested(runId)).toBe(false);

      const again = await services.conversations.addTurn(conv.id, {
        text: "Another",
      });
      expect(again.steered).toBe(false);
      await worker.tick();
      expect(must(await run(again.runId))["status"]).toBe("succeeded");
    });

    it("stops before anything was written without repeating the earlier reply, and a queued answer at once", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      await core.sql`
        insert into conversation_turns (conversation_id, seq, role, text)
        values (${conv.id}, 1, 'owner', 'Hi'), (${conv.id}, 2, 'bot', 'OLD')`;
      const { runId } = await services.conversations.addTurn(conv.id, {
        text: "Think",
      });
      scripts["owner"] = [[{ hang: true }]];
      const ran = worker.tick();
      await vi.waitFor(() =>
        expect(harness.history.at(-1)?.prompts).toHaveLength(1),
      );
      await services.runs.cancel(runId);
      await ran;
      const queued = await services.conversations.addTurn(conv.id, {
        text: "Never mind",
      });
      expect((await services.runs.cancel(queued.runId)).status).toBe(
        "cancelled",
      );
      expect(await turnsOf(conv.id)).toEqual([
        "owner: Hi",
        "bot: OLD",
        "owner: Think",
        "mark: You stopped this answer.",
        "owner: Never mind",
        "mark: You stopped this answer.",
      ]);
    });

    it("does not stop a running timer run", async () => {
      const b = await bot();
      const id = await insertRun(core.sql, {
        botId: b,
        origin: "timer",
        instruction: "x",
      });
      await takeNext(core.sql);
      await expect(services.runs.cancel(id)).rejects.toMatchObject({
        code: "conflict",
      });
      expect(ctx.bus.stopRequested(id)).toBe(false);
    });

    it("gives a message to the run that is answering, and stores one reply below it", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      const { runId } = await services.conversations.addTurn(conv.id, {
        text: "Plan dinner",
      });
      scripts["owner"] = [
        [{ text: "Pasta." }, { awaitSteer: true }, { text: "Then rice." }],
      ];
      const started = firstText(runId);
      const ran = worker.tick();
      await started;
      const steer = await services.conversations.addTurn(conv.id, {
        text: "No gluten",
      });
      expect(steer).toMatchObject({ runId, steered: true });
      await ran;
      expect(harness.history).toHaveLength(1);
      expect(must(harness.history[0]).steers).toEqual([
        "The owner's new message:\nNo gluten",
      ]);
      expect(await turnsOf(conv.id)).toEqual([
        "owner: Plan dinner",
        "owner: No gluten",
        "bot: Pasta.\n\nThen rice.",
      ]);
      expect(must(await run(runId))["prompt"]).toContain("No gluten");
      expect(await count("runs")).toBe(1);
    });

    it("puts the reply below a steering message that came after a card", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      const { runId } = await services.conversations.addTurn(conv.id, {
        text: "Set a timer",
      });
      scripts["owner"] = [
        [
          { tool: "timer_create", args: timerArgs },
          { text: "Proposed." },
          { awaitSteer: true },
          { text: "Noted." },
        ],
      ];
      const started = firstText(runId);
      const ran = worker.tick();
      await started;
      await services.conversations.addTurn(conv.id, { text: "Thanks" });
      await ran;
      expect((await turnsOf(conv.id)).map((t) => t.split(":")[0])).toEqual([
        "owner",
        "card",
        "owner",
        "bot",
      ]);
    });

    it("gives a queued run every message written before it starts", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      await services.conversations.addTurn(conv.id, { text: "First" });
      const second = await services.conversations.addTurn(conv.id, {
        text: "Second",
      });
      expect(second.steered).toBe(true);
      await worker.tick();
      expect(must(harness.history[0]).prompts[0]).toContain("First\n\nSecond");
      expect(must(harness.history[0]).steers).toEqual([]);
      expect(await count("runs")).toBe(1);
    });

    it("answers a message that came too late for the run in a next run", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      const { runId } = await services.conversations.addTurn(conv.id, {
        text: "One",
      });
      scripts["owner"] = [[{ text: "Answer one" }], [{ text: "Answer two" }]];
      // Written while the ended session's result is read.
      const result = harness.result.bind(harness);
      const spy = vi
        .spyOn(harness, "result")
        .mockImplementationOnce(async (sid) => {
          const late = await services.conversations.addTurn(conv.id, {
            text: "Two",
          });
          expect(late).toMatchObject({ runId, steered: true });
          return result(sid);
        });
      await worker.tick();
      expect(await count("runs", "status = 'queued'")).toBe(1);
      await worker.tick();
      spy.mockRestore();
      expect(await turnsOf(conv.id)).toEqual([
        "owner: One",
        "bot: Answer one",
        "owner: Two",
        "bot: Answer two",
      ]);
    });

    it("still gives the reply when OpenCode's event stream is down: from the message list, once it completes", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      const { runId } = await services.conversations.addTurn(conv.id, {
        text: "Book a table",
      });
      harness.textEvents = false;
      scripts["owner"] = [
        [{ text: "Booking" }, { waitMs: 200 }, { text: " done." }],
      ];
      const streamed: string[] = [];
      const completeAtEach: (boolean | undefined)[] = [];
      const off = ctx.bus.on(runId, (e) => {
        if (e.type !== "text") return;
        streamed.push(e.text);
        completeAtEach.push(
          harness.history.find((x) => x.agent === "owner")?.complete,
        );
      });
      try {
        await worker.tick();
      } finally {
        off();
      }
      // Without the event stream nothing shows mid-reply; whether the last
      // read lands before the run ends depends on timing, so at most one
      // piece, the whole reply, and only after it completed.
      expect(streamed.length).toBeLessThanOrEqual(1);
      if (streamed.length) {
        expect(streamed).toEqual(["Booking done."]);
        expect(completeAtEach).toEqual([true]);
      }
      expect(must(await run(runId))["output"]).toBe("Booking done.");
    });

    it("does not list a read tool for an integration the bot was not granted, and refuses a forced call with not_granted", async () => {
      const b = await bot("nogrant", ["events"]);
      const conv = await services.conversations.create(b);
      await services.conversations.addTurn(conv.id, { text: "read" });
      scripts["owner"] = [
        [
          {
            tool: "read_line_messages_in_window",
            args: {
              from: bkk("00:00").toISOString(),
              to: bkk("01:00").toISOString(),
              limit: 10,
            },
            force: true,
          },
        ],
      ];
      await worker.tick();
      const s = must(harness.history.at(-1));
      expect(s.offered.some((t) => t.startsWith("brokk_read_"))).toBe(false);
      expect(s.toolResults[0]?.text).toBe("not_granted");
    });

    it("holds reads to what is left of the message limit", async () => {
      config.messageLimit = 5;
      const b = await bot();
      for (let i = 0; i < 8; i++)
        await event({ sentAt: new Date(bkk("00:00").getTime() + i * 60_000) });
      const conv = await services.conversations.create(b);
      await services.conversations.addTurn(conv.id, { text: "read" });
      const args = {
        from: bkk("00:00").toISOString(),
        to: bkk("01:00").toISOString(),
        limit: 100,
      };
      scripts["owner"] = [
        [
          { tool: "read_line_messages_in_window", args },
          { tool: "read_line_messages_in_window", args },
        ],
      ];
      await worker.tick();
      const s = must(harness.history.at(-1));
      expect(s.toolResults[0]?.isError).toBe(false);
      expect(s.toolResults[0]?.text).toContain("(the run's message limit)");
      expect(s.toolResults[1]?.text).toBe("message_limit");
      expect(must(await lastRun("owner"))["message_count"]).toBe(5);
    });

    // ------------------------------------------------------------ requests

    it("expires a request nobody answers after 7 days of test clock", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      await services.conversations.addTurn(conv.id, { text: "timer please" });
      scripts["owner"] = [[{ tool: "timer_create", args: timerArgs }]];
      await worker.tick();
      clock.advance(7 * 24 * 3600_000 - 60_000);
      expect(await expireRequests(core.sql)).toBe(0);
      clock.advance(120_000);
      expect(await expireRequests(core.sql)).toBe(1);
      expect((await core.sql`select state from requests`)[0]?.["state"]).toBe(
        "expired",
      );
    });

    it("starts no run in the second bot until the hand-off card is confirmed; then its result is a feed post and a note", async () => {
      const a = await bot("first");
      const b2 = await bot("second");
      const conv = await services.conversations.create(a);
      await services.conversations.addTurn(conv.id, {
        text: "ask second to do X",
      });
      scripts["owner"] = [
        [
          { tool: "handoff_request", args: { toBot: "second", task: "Do X." } },
          { text: "asked" },
        ],
      ];
      await worker.tick();
      const req = must(
        (await core.sql<{ id: string }[]>`select id from requests`)[0],
      );
      expect(await count("runs", `bot_id = '${b2}'`)).toBe(0);
      expect(await worker.tick()).toBe(false);
      await services.requests.confirm(req.id);
      expect(
        await count("runs", `bot_id = '${b2}' and origin = 'handed_task'`),
      ).toBe(1);
      scripts["handed-task"] = [[{ text: "Result of X" }]];
      await worker.tick();
      const post = must(
        (
          await core.sql<
            { bot_id: string; handoff_request_id: string; text: string }[]
          >`select * from feed_posts`
        )[0],
      );
      expect(post).toMatchObject({
        bot_id: b2,
        handoff_request_id: req.id,
        text: "Result of X",
      });
      const notes = await core.sql<{ text: string }[]>`
      select text from conversation_turns where conversation_id = ${conv.id} and role = 'note'`;
      expect(notes.map((x) => x.text)).toEqual(["Result of X"]);
    });

    // ------------------------------------------------------------ checkpoints

    it("writes a checkpoint through the checkpoint agent past 40 turns; the next session is imported with it and only the turns after it", async () => {
      const b = await bot();
      const conv = await services.conversations.create(b);
      for (let i = 1; i <= 40; i++) {
        await core.sql`
        insert into conversation_turns (conversation_id, seq, role, text)
        values (${conv.id}, ${i}, ${i % 2 ? "owner" : "bot"}, ${`turn ${i}`})`;
      }
      await services.conversations.addTurn(conv.id, { text: "turn 41" });
      scripts["owner"] = [
        [{ text: "turn 42" }],
        [{ text: "turn 44" }],
        [{ text: "turn 46" }],
      ];
      scripts["checkpoint"] = [[{ text: "SUMMARY-OF-1-TO-42" }]];
      await worker.tick();
      // The reply does not wait for it: it is written in the background.
      expect(await count("conversation_checkpoints")).toBe(0);
      expect(await worker.compact()).toBe(true);
      expect(await worker.compact()).toBe(false);
      const first = must(harness.history.find((s) => s.agent === "owner"));
      expect(first.imported?.turns).toHaveLength(40);
      const cp = must(harness.history.find((s) => s.agent === "checkpoint"));
      expect(cp.offered).toEqual([]);
      expect(cp.prompts[0]).toContain("turn 42");
      const stored = await core.sql<
        { through_seq: number; text: string }[]
      >`select * from conversation_checkpoints`;
      expect(stored).toEqual([
        expect.objectContaining({
          through_seq: 42,
          text: "SUMMARY-OF-1-TO-42",
        }),
      ]);

      await services.conversations.addTurn(conv.id, { text: "turn 43" });
      await worker.tick();
      const second = must(
        harness.history.filter((s) => s.agent === "owner")[1],
      );
      expect(second.imported?.summary).toContain("SUMMARY-OF-1-TO-42");
      expect(second.imported?.turns).toEqual([]);
      expect(second.prompts[0]).toContain("turn 43");

      await services.conversations.addTurn(conv.id, { text: "turn 45" });
      await worker.tick();
      const third = must(harness.history.filter((s) => s.agent === "owner")[2]);
      expect(third.imported?.turns.map((t) => t.text)).toEqual([
        "turn 43",
        "turn 44",
      ]);
      expect(await count("conversation_checkpoints")).toBe(1);
    });

    async function withTurns(turns: number): Promise<string> {
      const conv = await services.conversations.create(await bot(`b${turns}`));
      await core.sql`
        insert into conversation_turns (conversation_id, seq, role, text)
        select ${conv.id}, i, 'bot', 'post ' || i from generate_series(1, ${turns}::int) i`;
      return conv.id;
    }

    it("answers first when timer posts passed 40 turns; past 80 the reply waits for the checkpoint", async () => {
      const soft = await withTurns(47);
      await services.conversations.addTurn(soft, { text: "hello" });
      // Its message waits for an answer: nothing may sum it up yet.
      expect(await worker.compact()).toBe(false);
      await worker.tick();
      expect(harness.history.map((s) => s.agent)).toEqual(["owner"]);
      expect(harness.history[0]?.imported?.turns).toHaveLength(47);

      const hard = await withTurns(81);
      await services.conversations.addTurn(hard, { text: "hello" });
      scripts["checkpoint"] = [[{ text: "SUMMARY" }]];
      await worker.tick();
      expect(harness.history.map((s) => s.agent)).toEqual([
        "owner",
        "checkpoint",
        "owner",
      ]);
      expect(harness.history[2]?.imported?.summary).toContain("SUMMARY");
    });

    it("measures each checkpoint with its cause, and the wait for a reply's first words", async () => {
      const seen: [string, string][] = [];
      let first = 0;
      const measured = new RunWorker({
        ...ctx,
        harness,
        toolServer: tools,
        streamMs: 50,
        instruments: {
          ...noRunInstruments,
          checkpoint: (outcome, cause, ms) => {
            expect(ms).toBeGreaterThan(0);
            seen.push([outcome, cause]);
          },
          firstText: (ms) => {
            expect(ms).toBeGreaterThanOrEqual(0);
            first++;
          },
        },
      });
      const conv = await withTurns(81);
      scripts["checkpoint"] = [[{ text: "ONE" }], [{ fail: true }]];
      await services.conversations.addTurn(conv, { text: "hello" });
      await measured.tick();
      expect(seen).toEqual([["ok", "reply"]]);
      expect(first).toBe(1);
      await withTurns(41);
      await measured.compact();
      expect(seen[1]).toEqual(["failed", "background"]);
      expect(first).toBe(1);
    });

    it("answers an owner's message beside a background checkpoint", async () => {
      const conv = await withTurns(41);
      scripts["checkpoint"] = [[{ waitMs: 600 }, { text: "SUMMARY" }]];
      const compacting = worker.compact();
      while (!harness.history[0]?.prompts.length)
        await new Promise((r) => setTimeout(r, 5));
      await services.conversations.addTurn(conv, { text: "hello" });
      await worker.tick();
      expect((await lastRun("owner"))?.["status"]).toBe("succeeded");
      expect(await count("conversation_checkpoints")).toBe(0);
      expect(await compacting).toBe(true);
      // The message and its answer came after what it sums up.
      const [cp] = await core.sql`
        select through_seq, text, run_id from conversation_checkpoints`;
      expect(cp).toEqual({ through_seq: 41, text: "SUMMARY", run_id: null });
    });

    it("does not try a failed background checkpoint again at once", async () => {
      await withTurns(41);
      scripts["checkpoint"] = [[{ fail: true }]];
      expect(await worker.compact()).toBe(true);
      expect(await worker.compact()).toBe(false);
      expect(await count("conversation_checkpoints")).toBe(0);
    });

    it("the started worker writes a due checkpoint by itself when idle", async () => {
      await withTurns(41);
      scripts["checkpoint"] = [[{ text: "SUMMARY" }]];
      worker.start();
      try {
        await expect
          .poll(() => count("conversation_checkpoints"), { timeout: 4000 })
          .toBe(1);
      } finally {
        await worker.stop();
      }
    });

    // ------------------------------------------------------------ workspace, restart, seed

    it("fails a run with workspace_refused when the check refuses its directory, without creating a session", async () => {
      const b = await bot();
      const id = await insertRun(core.sql, {
        botId: b,
        origin: "handed_task",
        instruction: "x",
      });
      harness.refuse.add(id);
      await worker.tick();
      expect(await run(id)).toMatchObject({
        status: "failed",
        failure: "workspace_refused",
      });
      expect(harness.history).toHaveLength(0);
      expect(await harness.listDirectories()).toEqual([]);
    });

    it("marks a run left running by a restart interrupted_by_restart, removes its session and directory, and counts nothing toward pausing", async () => {
      const b = await bot();
      const t = await services.schedules.createTimer(b, {
        label: "S",
        schedule: { times: ["06:00"], days: null },
        instruction: "x",
      });
      const id = await insertRun(core.sql, {
        botId: b,
        origin: "timer",
        timerId: t.id,
      });
      await harness.createDirectory(id);
      const sid = await harness.createSession({
        agent: "timer",
        directory: `/work/s/${id}`,
        title: "brokk run",
      });
      await core.sql`update runs set status = 'running', session_id = ${sid} where id = ${id}`;
      await worker.recover();
      expect(await run(id)).toMatchObject({
        status: "failed",
        failure: "interrupted_by_restart",
        session_id: null,
      });
      expect(await harness.sessionExists(sid)).toBe(false);
      expect(await harness.listDirectories()).toEqual([]);
      expect((await services.schedules.listTimers(b))[0]?.failureStreak).toBe(
        0,
      );
    });

    it("seeds butler once, with its timers, watch and grants; a newer instructions.md replaces unedited instructions and is only offered for edited ones", async () => {
      const seed = (text: string) =>
        seedButler(core.sql, text, { watches: true });
      expect(await seed("v1")).toBe("created");
      const id = must(
        (
          await core.sql<
            { id: string }[]
          >`select id from bots where name = 'butler'`
        )[0]?.id,
      );
      const made = await services.bots.get(id);
      expect(
        made.timers.map((t) => [t.label, t.schedule.times, t.enabled]),
      ).toEqual([
        ["Summary", ["00:00", "06:00", "12:00", "18:00"], true],
        ["Next 7 days", ["08:00"], true],
      ]);
      expect(made.triggers).toEqual([]);
      const [owner] = await core.sql<{ display_name: string }[]>`
        select u.display_name from users u join bots b on b.user_id = u.id where b.id = ${id}`;
      expect(made.watches).toHaveLength(1);
      expect(made.watches[0]).toMatchObject(
        butlerWatch(must(owner).display_name, true),
      );
      expect(
        Object.fromEntries(
          made.grants.map((g) => [g.integration, [...g.capabilities].sort()]),
        ),
      ).toEqual({
        line: ["events", "read"],
        freshrss: ["events", "read"],
        caldav: ["action", "read"],
      });
      expect(made.toolGrants).toEqual(["browser"]);

      expect(await seed("v1")).toBe("unchanged");
      expect(await seed("v2")).toBe("replaced");
      expect((await services.bots.get(id)).instructions).toBe("v2");
      await updateBot(core.sql, id, { instructions: "mine" });
      expect(await seed("v3")).toBe("offered");
      const view = await services.bots.get(id);
      expect(view.instructions).toBe("mine");
      expect(view.offeredInstructions.offered).toBe(true);
      expect((await services.bots.applyDefault(id)).instructions).toBe("v3");
      await services.bots.remove(id);
      expect(await seed("v4")).toBe("absent");
      expect(await count("bots", "name = 'butler'")).toBe(0);

      // A bot the owner makes with the name later is theirs.
      const own = await insertBot(core.sql, {
        name: "butler",
        instructions: "my own",
      });
      expect(await seed("v5")).toBe("absent");
      expect((await services.bots.get(own)).instructions).toBe("my own");
    });

    it("leaves an installation from before butler as it is", async () => {
      await core.sql`
        insert into platform_state (key, value) values ('digester_seeded_at', '{}'::jsonb)`;
      const old = await insertBot(core.sql, {
        name: "digester",
        instructions: "old",
        defaultVersion: "old",
      });
      expect(await seedButler(core.sql, "v1", { watches: true })).toBe(
        "absent",
      );
      expect(await count("bots", "true")).toBe(1);
      expect((await services.bots.get(old)).instructions).toBe("old");
    });

    it("makes butler's watch switched off where watches do not work", async () => {
      await seedButler(core.sql, "v1", { watches: false });
      expect(await count("watches", "not enabled")).toBe(1);
    });

    it("keeps butler's choices within a choice's length for any owner name", () => {
      for (const name of ["Sam", "x".repeat(30), "x".repeat(80)])
        for (const c of butlerWatch(name, true).choices)
          expect(c.length).toBeLessThanOrEqual(CHOICE_MAX_CHARS);
    });

    // ------------------------------------------------------------ telemetry

    it("leaves a known string from a message, a tool argument and a reply in no log record, span or stdout line", async () => {
      const exported: string[] = [];
      type Opts = Parameters<typeof setupTelemetry>[0];
      const spanExporter: NonNullable<Opts["spanExporter"]> = {
        export(batch, done) {
          for (const s of batch)
            exported.push(
              JSON.stringify({
                name: s.name,
                attributes: s.attributes,
                events: s.events,
              }),
            );
          done({ code: 0 });
        },
        shutdown: async () => {},
      };
      const logExporter: NonNullable<Opts["logExporter"]> = {
        export(batch, done) {
          for (const l of batch)
            exported.push(
              JSON.stringify({ body: l.body, attributes: l.attributes }),
            );
          done({ code: 0 });
        },
        forceFlush: async () => {},
        shutdown: async () => {},
      };
      const telemetry: Telemetry = setupTelemetry({
        serviceName: "brokk-core",
        spanExporter,
        logExporter,
        console: true,
      });
      const write = process.stdout.write.bind(process.stdout);
      const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
        chunk: unknown,
        ...rest: unknown[]
      ) => {
        exported.push(String(chunk));
        return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stdout.write);
      try {
        clock.set(bkk("05:00"));
        const b = await bot();
        await services.schedules.createTimer(b, {
          label: "S",
          schedule: { times: ["06:00"], days: null },
          instruction: "x",
        });
        await services.schedules.createTrigger(b, {
          label: "Q",
          integration: "line",
          filter: {},
          instruction: "y",
          collectSeconds: 0,
        });
        const m = await event({ body: SECRET, storedAt: bkk("05:30") });
        clock.set(bkk("06:00"));
        await timerTick(ctx);
        await triggerTick(ctx);
        scripts["timer"] = [
          [{ tool: "feed_post", args: { text: SECRET } }, { text: SECRET }],
        ];
        scripts["trigger"] = [
          [
            {
              tool: "alert_raise",
              args: {
                text: SECRET,
                sourceMessageIds: [m.id],
                draftReply: SECRET,
              },
            },
            { text: SECRET },
          ],
        ];
        scripts["owner"] = [
          [
            {
              tool: "timer_create",
              args: { ...timerArgs, instruction: SECRET },
            },
            { text: SECRET },
          ],
        ];
        await worker.tick();
        await worker.tick();
        const conv = await services.conversations.create(b);
        await services.conversations.addTurn(conv.id, { text: SECRET });
        await worker.tick();
        expect(await count("feed_posts")).toBe(1);
        expect(await count("alerts")).toBe(1);
        expect(await count("requests")).toBe(1);
        await telemetry.flush();
      } finally {
        spy.mockRestore();
        await telemetry.shutdown();
      }
      expect(exported.length).toBeGreaterThan(0);
      expect(exported.join("\n")).not.toContain(SECRET);
    });
  },
);
