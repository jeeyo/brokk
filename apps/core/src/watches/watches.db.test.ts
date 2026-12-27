// Phase 13 on a real PostgreSQL 17, with an integration brokk does not have:
// whatever works for it here works for any integration from its declaration
// alone. The decision model and the harness are doubles; the tools, the
// cards, the worker and the checker are the real ones.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { randomBytes } from "node:crypto";
import type { CapabilityDeclaration } from "@brokk/integration-api";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { insertBot } from "../bots/store.js";
import { resetClock, setClock, TestClock } from "../clock.js";
import { RUNS_DEFAULTS } from "../config.js";
import { FakeHarness, type FakeStep } from "../harness/fake-harness.js";
import { createToolServer } from "../harness/tool-server.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { noRunInstruments } from "../observe/instruments.js";
import { noWatchInstruments } from "../observe/watch-instruments.js";
import type { RunsContext } from "../runs/context.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { insertRun } from "../runs/queue.js";
import { RunWorker } from "../runs/worker.js";
import type { Services } from "../services.js";
import { setWatchAccess, type WatchAccess } from "./access.js";
import { WatchChecker } from "./checker.js";
import { DecisionError, type DecisionModel } from "./decision.js";
import { listWatchTiming, setWatchTiming } from "./timing.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const TZ = "Asia/Bangkok";
const ACCOUNT = "00000000-0000-4000-8000-000000000001";

const PARCELS = {
  integration: "parcels",
  title: "Parcels",
  description: "Parcels on their way, and messages from couriers.",
  capabilities: ["events", "read"],
  reads: [
    {
      name: "on_the_way",
      input: { until: { type: "date", required: true } },
      output: "json",
      watch: { list: "parcels", key: ["id"] },
    },
    { name: "depot", input: {}, output: "json" },
    { name: "sync", input: {}, output: "json" },
    {
      name: "photo",
      input: { mediaRef: { type: "string", max: 100 } },
      output: "binary",
    },
  ],
  actions: [],
  purge: false,
  login: "none",
  watch: { refresh: "sync", minMinutes: 10 },
} as unknown as CapabilityDeclaration;

function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error("missing value");
  return v;
}

describe.skipIf(!adminUrl)("watches on PostgreSQL 17", () => {
  const database = `brokk_coretest_watches_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let clock: TestClock;
  let ctx: RunsContext;
  let services: Services;
  let worker: RunWorker;
  let harness: FakeHarness;
  let checker: WatchChecker;
  let scripts: Record<string, FakeStep[][]>;

  /** What the reads answer; a function may throw. */
  let results: Record<string, () => unknown>;
  let reads: { name: string; input: Record<string, unknown> }[];
  /** What the decision model was asked, and how it answers. */
  let asked: {
    state: string;
    wake: readonly string[];
  }[];
  let answer: (state: string) => number;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 6 });
    await core.sql`
      insert into integrations (name, capabilities)
      values ('parcels', ${["events", "read"]}::text[])`;
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats, platform_state cascade`;
    clock = new TestClock(new Date("2026-11-18T09:00:00+07:00"));
    setClock(clock);
    results = {
      sync: () => ({}),
      depot: () => ({ queue: 1 }),
      on_the_way: () => ({ parcels: [] }),
    };
    reads = [];
    asked = [];
    answer = (s) =>
      s.includes("URGENT") ? 0.97 : s.includes("maybe") ? 0.3 : 0.03;
    const access: WatchAccess = {
      names: () => ["parcels"],
      declaration: (n) => (n === "parcels" ? PARCELS : undefined),
      read: async (_i, _a, name, input) => {
        reads.push({ name, input });
        return must(results[name])();
      },
    };
    setWatchAccess(access);
    const model: DecisionModel = {
      ask: async (state, { wake }) => {
        asked.push({ state, wake });
        return answer(state);
      },
    };
    checker = new WatchChecker({
      sql: core.sql,
      access,
      model,
      instruments: noWatchInstruments,
      timeZone: TZ,
      itemsPerCheck: 3,
    });
    ctx = {
      sql: core.sql,
      config: {
        ...RUNS_DEFAULTS,
        harnessUrl: "",
        harnessPassword: "",
        workspaceUrl: "",
        workspaceToken: "",
        toolServerUrl: "",
        timeZone: TZ,
        deadlineSeconds: 2,
        checkpointDeadlineSeconds: 2,
      },
      heartbeats: dbHeartbeatReader(core.sql),
      grants: dbGrantReader(core.sql),
      line: undefined as never,
      integrations: () => ["parcels"],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
    };
    const tools = createToolServer(ctx);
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

  afterEach(() => {
    resetClock();
    setWatchAccess(undefined);
  });

  async function bot(caps = ["events", "read"]): Promise<string> {
    const id = await insertBot(core.sql, {
      name: "b",
      instructions: "Be brief.",
    });
    if (caps.length)
      await core.sql`
        insert into bot_integration_grants (bot_id, integration, capabilities)
        values (${id}, 'parcels', ${caps}::text[])`;
    return id;
  }

  async function event(
    body: string | null,
    o: { image?: boolean; direct?: boolean } = {},
  ): Promise<string> {
    const id = `m-${randomBytes(4).toString("hex")}`;
    const at = clock.now().toISOString();
    await core.sql`
      insert into events (integration, account, external_id, chat_id, chat_kind, chat_name,
        sender_id, sender_name, from_owner, kind, body, media_ref, sent_at, stored_at)
      values ('parcels', ${ACCOUNT}, ${id}, ${o.direct ? "dm" : "c1"},
        ${o.direct ? "direct" : "group"}, ${o.direct ? "Ann" : "Couriers"}, 's1', 'Ann', false,
        ${o.image ? "image" : "text"}, ${body}, ${o.image ? "ref-1" : null},
        ${at}::timestamptz, ${at}::timestamptz)`;
    return id;
  }

  const minutes = (n: number) =>
    clock.set(new Date(clock.now().getTime() + n * 60_000));
  const onEvents = {
    label: "Courier messages",
    source: { kind: "events", integration: "parcels" },
    choices: ["needs the owner today"],
    instruction: "Tell me about it.",
  };
  const onDepot = {
    label: "Depot",
    source: { kind: "read", integration: "parcels", read: "depot", input: {} },
    choices: ["a long queue"],
    instruction: "Say how long the queue is.",
    everyMinutes: 10,
  };
  const outcomes = async () =>
    (
      await core.sql<{ outcome: string }[]>`
        select outcome from watch_items order by id`
    ).map((r) => r.outcome);
  const prompt = () => must(must(harness.history.at(-1)).prompts[0]);

  it("turns the owner's words into a watch through a card, and only the card creates it", async () => {
    const b = await bot(["read"]);
    const conv = await services.conversations.create(b);
    await services.conversations.addTurn(conv.id, {
      text: "tell me when a courier needs something",
    });
    scripts["owner"] = [
      [
        { tool: "watch_create", args: onEvents },
        {
          tool: "integration_access",
          args: { integration: "parcels", capabilities: ["events", "read"] },
        },
        { tool: "watch_create", args: onEvents },
        { text: "Two cards." },
      ],
    ];
    expect(await worker.tick()).toBe(true);
    expect(prompt()).toContain('"integration":"parcels"');
    expect(prompt()).toContain("A watch keeps an eye on something");
    const s = must(harness.history.at(-1));
    expect(s.toolResults[0]?.text).toContain("not_granted");
    expect(s.toolResults[2]?.isError).toBe(false);
    expect(await core.sql`select 1 from watches`).toHaveLength(0);

    const cards = await services.requests.list({ botId: b });
    const watchCard = must(cards.find((c) => c.heading === "Create watch"));
    const access = must(
      cards.find((c) => c.heading === "Change integration access"),
    );
    expect(JSON.stringify(watchCard)).toContain("needs the owner today");
    expect(JSON.stringify(watchCard)).toContain("Every 10 minutes, all day");
    expect((await services.requests.confirm(access.requestId)).state).toBe(
      "done",
    );
    expect((await services.requests.confirm(watchCard.requestId)).state).toBe(
      "done",
    );
    const [w] = await services.schedules.listWatches(b);
    expect(w).toMatchObject({
      label: "Courier messages",
      everyMinutes: 10,
      choices: ["needs the owner today"],
      ownerNames: [],
      sensitivity: "normal",
      maxWakesPerDay: 6,
    });
    expect((await services.bots.get(b)).watches).toHaveLength(1);
  });

  it("judges each new event once, wakes the bot only on a yes, and lets it alert", async () => {
    const b = await bot();
    await event("URGENT but before the watch");
    await services.schedules.createWatch(b, onEvents);
    expect((await checker.tick()).queued).toEqual([]);
    expect(asked).toHaveLength(0);
    expect(reads.map((r) => r.name)).toEqual(["sync"]);

    await event("parcel left the depot");
    minutes(10);
    expect((await checker.tick()).queued).toEqual([]);
    expect(await outcomes()).toEqual(["no"]);

    const id = await event("URGENT: sign for it by noon");
    await event("maybe tomorrow");
    minutes(10);
    expect((await checker.tick()).queued).toHaveLength(1);
    // Each message is judged alone.
    expect(asked[1]?.state).not.toContain("parcel left the depot");
    expect(asked).toHaveLength(3);

    scripts["watch"] = [
      [
        {
          tool: "alert_raise",
          args: { text: "Sign by noon", sourceMessageIds: [id] },
        },
        { tool: "watch_create", args: onEvents, force: true },
        { text: "told" },
      ],
    ];
    expect(await worker.tick()).toBe(true);
    expect(prompt()).toContain("URGENT: sign for it by noon");
    expect(prompt()).toContain("maybe tomorrow");
    expect(prompt()).toContain("needs the owner today");
    const s = must(harness.history.at(-1));
    expect(s.agent).toBe("watch");
    expect(s.toolResults[0]?.isError).toBe(false);
    expect(s.toolResults[1]?.text).toBe("origin_refused");
    minutes(10);
    expect((await checker.tick()).queued).toEqual([]);
    expect(asked).toHaveLength(3);
  });

  it("wakes once when a reading turns to yes, again only after a clear no, and can alert from it", async () => {
    const b = await bot();
    await services.schedules.createWatch(b, onDepot);
    const step = async (queue: string) => {
      results["depot"] = () => ({ queue });
      minutes(10);
      return (await checker.tick()).queued.length;
    };
    expect(await step("short")).toBe(0);
    expect(await step("short")).toBe(0);
    expect(asked).toHaveLength(1); // unchanged: not judged again
    expect(await step("URGENT 40")).toBe(1);

    scripts["watch"] = [
      [
        {
          tool: "alert_raise",
          args: { text: "Queue 40", sourceMessageIds: ["reading-0"] },
        },
        { text: "x" },
      ],
    ];
    const item = must(
      (await core.sql<{ id: string }[]>`select id from watch_items`)[0],
    ).id;
    scripts["watch"][0]?.splice(1, 0, {
      tool: "alert_raise",
      args: {
        text: "Queue 40",
        sourceMessageIds: [`reading-${item}`],
      },
    });
    expect(await worker.tick()).toBe(true);
    expect(prompt()).toContain(`reading-${item}`);
    const s = must(harness.history.at(-1));
    expect(s.toolResults.map((r) => r.isError)).toEqual([true, false]);

    expect(await step("URGENT 41")).toBe(0);
    expect(await step("maybe 30")).toBe(0);
    expect(await step("URGENT 42")).toBe(0);
    expect(await step("short")).toBe(0);
    expect(await step("URGENT 50")).toBe(1);
  });

  it("takes a list's first look as known, then judges new and changed entries", async () => {
    const b = await bot();
    results["on_the_way"] = () => ({ parcels: [{ id: 1, note: "URGENT" }] });
    await services.schedules.createWatch(b, {
      ...onDepot,
      source: {
        kind: "read",
        integration: "parcels",
        read: "on_the_way",
        input: { until: "today+7d" },
      },
    });
    expect((await checker.tick()).queued).toEqual([]);
    expect(reads.at(-1)).toEqual({
      name: "on_the_way",
      input: { until: "2026-11-25" },
    });
    expect(await outcomes()).toEqual(["baseline"]);
    results["on_the_way"] = () => ({
      parcels: [
        { id: 1, note: "URGENT" },
        { id: 2, note: "URGENT too" },
      ],
    });
    minutes(10);
    expect((await checker.tick()).queued).toHaveLength(1);
    expect(asked).toHaveLength(1);
    // Emptied by retention: still known.
    await core.sql`update watch_items set content = null, pending = false`;
    minutes(10);
    await checker.tick();
    expect(asked).toHaveLength(1);
  });

  it("judges while a run works: the decision model has its own place", async () => {
    const b = await bot();
    await services.schedules.createWatch(b, onEvents);
    await event("URGENT");
    await insertRun(core.sql, { botId: b, origin: "owner", instruction: "x" });
    expect((await checker.tick()).queued).toHaveLength(1);
    expect(asked).toHaveLength(1);
  });

  it("checks when the admin says, and moves the watches that had the old times", async () => {
    const b = await bot();
    const make = (o: object) =>
      services.schedules.createWatch(b, { ...onEvents, ...o });
    const usual = await make({});
    const slower = await make({ everyMinutes: 60 });
    const own = await make({ hours: { from: "09:00", to: "10:00" } });
    const at = async () =>
      new Map(
        (await services.schedules.listWatches(b)).map((w) => [
          w.id,
          [w.everyMinutes, w.hours],
        ]),
      );
    expect(await listWatchTiming(core.sql)).toEqual([
      {
        integration: "parcels",
        title: "Parcels",
        everyMinutes: 10,
        hours: null,
      },
    ]);
    await checker.tick();
    expect(reads).toHaveLength(1);

    // Fewer minutes than the integration's own hint: the admin decides.
    const hours = { from: "08:00", to: "20:00" };
    await setWatchTiming(core.sql, "parcels", { everyMinutes: 3 });
    await setWatchTiming(core.sql, "parcels", { hours });
    let now = await at();
    expect(now.get(usual.id)).toEqual([3, hours]);
    expect(now.get(slower.id)).toEqual([60, hours]);
    expect(now.get(own.id)).toEqual([3, { from: "09:00", to: "10:00" }]);
    minutes(2);
    await checker.tick();
    expect(reads).toHaveLength(1);
    minutes(1);
    await checker.tick();
    expect(reads).toHaveLength(2);

    // More minutes: no watch may be faster, now or later.
    await setWatchTiming(core.sql, "parcels", { everyMinutes: 30 });
    now = await at();
    expect(now.get(usual.id)).toEqual([30, hours]);
    expect(now.get(slower.id)).toEqual([60, hours]);
    expect(await make({ everyMinutes: 5 })).toMatchObject({
      everyMinutes: 30,
      hours,
    });
    expect(
      await services.schedules.updateWatch(slower.id, { everyMinutes: 1 }),
    ).toMatchObject({ everyMinutes: 30 });

    await setWatchTiming(core.sql, "parcels", { hours: null });
    expect((await at()).get(usual.id)).toEqual([30, null]);
    for (const bad of [
      { everyMinutes: 0 },
      { everyMinutes: 1441 },
      { hours: { from: "8", to: "9" } },
      { other: 1 },
    ])
      await expect(
        setWatchTiming(core.sql, "parcels", bad),
      ).rejects.toMatchObject({ code: "bad_input" });
    await expect(
      setWatchTiming(core.sql, "nothing", { everyMinutes: 5 }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("goes on after a refused item, retries when the model is away, and caps each check", async () => {
    const b = await bot();
    await services.schedules.createWatch(b, onEvents);
    for (const t of ["a", "too long", "b", "c", "d"]) await event(t);
    let away = true;
    answer = (s) => {
      if (away) throw new DecisionError("unavailable");
      if (s.includes("too long")) throw new DecisionError("refused");
      return 0;
    };
    await checker.tick();
    expect(await outcomes()).toEqual([]);
    away = false;
    minutes(5);
    await checker.tick();
    expect(await outcomes()).toEqual(["no", "unsure", "no"]);
    minutes(1);
    await checker.tick();
    expect(await outcomes()).toEqual(["no", "unsure", "no", "no", "no"]);
  });

  it("ignores one-to-one chats when the owner says so, without asking a model", async () => {
    const b = await bot();
    const w = await services.schedules.createWatch(b, onEvents);
    await event("URGENT in private", { direct: true });
    await checker.tick();
    expect(asked).toHaveLength(1); // every kind of chat, unless told otherwise
    await worker.tick();

    const conv = await services.conversations.create(b);
    await services.conversations.addTurn(conv.id, {
      text: "ignore one-to-one chats",
    });
    scripts["owner"] = [
      [
        {
          tool: "watch_edit",
          args: {
            watchId: w.id,
            source: { ...onEvents.source, filter: { chatKind: "group" } },
          },
        },
        { text: "" },
      ],
    ];
    minutes(1);
    expect(await worker.tick()).toBe(true);
    expect(prompt()).toContain("ignore one-to-one chats");
    const card = must((await services.requests.list({ botId: b }))[0]);
    expect(JSON.stringify(card.rows)).toContain("Parcels: Group chats");
    expect((await services.requests.confirm(card.requestId)).state).toBe(
      "done",
    );

    await event("URGENT in private again", { direct: true });
    minutes(10);
    expect((await checker.tick()).queued).toEqual([]);
    expect(asked).toHaveLength(1);
    await event("URGENT in the group");
    minutes(10);
    expect((await checker.tick()).queued).toHaveLength(1);
    expect(asked).toHaveLength(2);
    expect(asked[1]?.state).not.toContain("in private");
  });

  it("leaves out a picture without text", async () => {
    const b = await bot();
    await services.schedules.createWatch(b, onEvents);
    await event(null, { image: true });
    expect((await checker.tick()).queued).toEqual([]);
    expect(asked).toEqual([]);
    expect(await outcomes()).toEqual([]);
  });

  it("calls the owner what the choices call them", async () => {
    const b = await bot();
    await core.sql`
      update users set display_name = 'Sam'
      where id = (select user_id from bots where id = ${b})`;
    await services.schedules.createWatch(b, {
      ...onEvents,
      choices: ["asks Sam a question"],
      ownerNames: ["Sammy"],
    });
    await event("sammy, are you in?");
    await checker.tick();
    expect(asked).toEqual([
      {
        state: "Group chat. Ann writes: Sam, are you in?",
        wake: ["asks Sam a question"],
      },
    ]);
  });

  it("does not turn on a watch without choices", async () => {
    const b = await bot();
    const w = await services.schedules.createWatch(b, onEvents);
    // As migration 0022 leaves those that had questions.
    await core.sql`update watches set choices = '[]', enabled = false`;
    await expect(
      services.schedules.updateWatch(w.id, { enabled: true }),
    ).rejects.toMatchObject({ code: "bad_input" });
    const on = await services.schedules.updateWatch(w.id, {
      enabled: true,
      choices: ["new"],
    });
    expect(on.enabled).toBe(true);
  });

  it("gives a failed run's items to the next one, and pauses after three failures", async () => {
    const b = await bot();
    const w = await services.schedules.createWatch(b, onEvents);
    await event("URGENT");
    scripts["watch"] = [[{ fail: true }], [{ fail: true }], [{ fail: true }]];
    for (let i = 0; i < 3; i++) {
      expect((await checker.tick()).queued).toHaveLength(1);
      await worker.tick();
      minutes(1);
    }
    const [v] = await services.schedules.listWatches(b);
    expect(v?.pausedAt).not.toBeNull();
    expect((await checker.tick()).queued).toEqual([]);
    expect((await services.schedules.resumeWatch(w.id)).pausedAt).toBeNull();
    expect((await checker.tick()).queued).toEqual([]); // starts afresh
  });

  it("keeps to the daily limit, the hours and the grant", async () => {
    const b = await bot();
    const w = await services.schedules.createWatch(b, {
      ...onEvents,
      maxWakesPerDay: 1,
      hours: { from: "08:00", to: "20:00" },
    });
    await event("URGENT 1");
    expect((await checker.tick()).queued).toHaveLength(1);
    await worker.tick();
    await event("URGENT 2");
    minutes(10);
    expect((await checker.tick()).queued).toEqual([]);
    expect(asked).toHaveLength(2);
    clock.set(new Date("2026-11-19T07:00:00+07:00"));
    await event("URGENT 3");
    // A new day, but outside the hours: nothing is judged and nobody is woken.
    expect((await checker.tick()).queued).toEqual([]);
    expect(asked).toHaveLength(2);
    // Without the grant neither, and nothing is handed over.
    clock.set(new Date("2026-11-19T09:00:00+07:00"));
    await core.sql`delete from bot_integration_grants`;
    expect((await checker.tick()).queued).toEqual([]);
    expect(asked).toHaveLength(2);
    await core.sql`
      insert into bot_integration_grants (bot_id, integration, capabilities)
      values (${b}, 'parcels', '{events}')`;
    minutes(10);
    expect((await checker.tick()).queued).toHaveLength(1);
    await worker.tick();
    expect(prompt()).toContain("URGENT 2");
    await services.schedules.removeWatch(w.id);
    expect(await core.sql`select 1 from watch_items`).toHaveLength(0);
  });

  it("hands what it was unsure about to the bot's next timer run", async () => {
    const b = await bot();
    await services.schedules.createWatch(b, onEvents);
    await event("maybe look at this");
    expect((await checker.tick()).queued).toEqual([]);
    const t = await services.schedules.createTimer(b, {
      label: "S",
      schedule: { times: ["12:00"], days: null },
      instruction: "Summarize.",
    });
    await insertRun(core.sql, {
      botId: b,
      origin: "timer",
      timerId: t.id,
      instruction: "Summarize.",
    });
    expect(await worker.tick()).toBe(true);
    expect(prompt()).toContain("Your watches were unsure");
    expect(prompt()).toContain("maybe look at this");
  });

  it("drops an answer to a question the owner has changed since", async () => {
    const b = await bot();
    const w = await services.schedules.createWatch(b, onEvents);
    await event("URGENT");
    let edited: Promise<unknown> | undefined;
    answer = () => {
      minutes(1);
      edited = services.schedules.updateWatch(w.id, { choices: ["new"] });
      return 0.99;
    };
    const slow = checker.tick();
    await slow;
    await edited;
    // Either the edit came first (dropped) or the answer did (stored): never a
    // stored answer after the edit.
    const [v] = await services.schedules.listWatches(b);
    expect(v?.choices).toEqual(["new"]);
    answer = () => 0;
    minutes(10);
    await checker.tick();
    expect((await outcomes()).length).toBe(1);
  });
});
