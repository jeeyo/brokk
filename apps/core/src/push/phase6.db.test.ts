// Phase 6 lane A "Done when" lines against a real PostgreSQL 17, with the
// in-process harness double (fake-harness.ts) whose scripted model calls
// brokk's real tool server, and the push fake in process.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { FIRST_ADMIN_ID } from "../users/store.js";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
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
import {
  createPushFake,
  type PushFake,
} from "../../../../test/fakes/push-fake.ts";
import { insertBot } from "../bots/store.js";
import { resetClock, setClock, TestClock } from "../clock.js";
import { RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { FakeHarness, type FakeStep } from "../harness/fake-harness.js";
import { createToolServer, type ToolServer } from "../harness/tool-server.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { LineQueries } from "../integrations/line-queries.js";
import { noRunInstruments } from "../observe/instruments.js";
import { resetOutputInstruments } from "../observe/output-instruments.js";
import type { RunsContext } from "../runs/context.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { RunWorker } from "../runs/worker.js";
import { triggerTick } from "../schedules/triggers.js";
import { timerTick } from "../schedules/timers.js";
import type { Services } from "../services.js";
import {
  decryptPush,
  testPushConfig,
  testSubscriptionKeys,
} from "./push-test-support.js";
import { createPushSender, testTransport, type PushSender } from "./send.js";
import { createPushService } from "./service.js";
import { runSystemPushes } from "./system.js";
import { setLineTriggers } from "../schedules/store.js";

// These tests start runs from LINE messages with triggers (off by default).
setLineTriggers(true);

function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error("missing value");
  return v;
}

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const TZ = "Asia/Bangkok";
const SECRET = "known-phase6-secret-ความลับ-9137";
const bkk = (hhmm: string, day = 19) =>
  new Date(`2026-11-${day}T${hhmm}:00+07:00`);
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13,
]);

function items(text: string): Record<string, unknown>[] {
  return text
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const EXAMPLE = [
  "root = List([heading, plans])",
  'heading = Text("แผนสัปดาห์นี้", variant="heading")',
  'plans = Table(columns=["วัน", "แผน"], rows=[["เสาร์ 21 พ.ย.", "กินข้าวกับแม่"]])',
].join("\n");

describe.skipIf(!adminUrl)("lane A phase 6 on PostgreSQL 17", () => {
  const database = `brokk_coretest_phase6_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let config: RunsConfig;
  let ctx: RunsContext;
  let tools: ToolServer;
  let harness: FakeHarness;
  let worker: RunWorker;
  let services: Services;
  let clock: TestClock;
  let fake: PushFake;
  let sender: PushSender;
  let fetched: string[];
  let scripts: Record<string, FakeStep[][]> = {};

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(
      `create database ${database} template template0 lc_collate 'C' lc_ctype 'C.UTF-8'`,
    );
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    // Migration 0007 applies on top of 0006, twice.
    await runMigrations(u.toString());
    await runMigrations(u.toString());
    core = createDb(u.toString(), {
      max: 6,
      applicationName: "brokk-core-phase6-test",
    });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  function build(): void {
    const grants = dbGrantReader(core.sql);
    fake = createPushFake();
    const fetchFn = ((input: URL, init: RequestInit) =>
      fake.handle(new Request(input, init))) as unknown as typeof fetch;
    const pushConfig = testPushConfig();
    sender = createPushSender({
      sql: core.sql,
      config: pushConfig,
      transport: testTransport("http://push-fake.example.test", fetchFn),
    });
    fetched = [];
    ctx = {
      sql: core.sql,
      config,
      heartbeats: dbHeartbeatReader(core.sql),
      grants,
      line: new LineQueries({
        sql: core.sql,
        grants,
        fetchImage: async (_account, mediaRef) => {
          fetched.push(mediaRef);
          return { bytes: PNG, contentType: "image/png" };
        },
      }),
      integrations: () => ["line"],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
      push: sender,
    };
    tools = createToolServer(ctx);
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
    services = createServices({
      ...ctx,
      pushService: createPushService({
        sql: core.sql,
        config: pushConfig,
        sender,
      }),
    });
  }

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats, platform_state, push_subscriptions, push_marks cascade`;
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
    scripts = {};
    build();
  });

  afterEach(() => resetClock());

  // ------------------------------------------------------------ helpers

  async function bot(name = "butler", caps = ["events", "read"]) {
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
    o: { body?: string | null; kind?: string; mediaRef?: string | null } = {},
  ): Promise<string> {
    const id = `m${++n}-${randomBytes(3).toString("hex")}`;
    const at = clock.now().toISOString();
    await core.sql`
      insert into events (integration, account, external_id, chat_id, chat_kind, chat_name, sender_id, sender_name,
        from_owner, kind, body, media_ref, sent_at, stored_at)
      values ('line', '00000000-0000-4000-8000-000000000001', ${id}, 'chat-a', 'group', 'Family', 's1', 'Ann', false, ${o.kind ?? "text"},
        ${o.body === undefined ? `text ${id}` : o.body}, ${o.mediaRef ?? null},
        ${at}::timestamptz, ${at}::timestamptz)`;
    return id;
  }

  const count = async (table: string, where = "true") =>
    Number(
      (
        await core.sql.unsafe<{ n: string }[]>(
          `select count(*) as n from ${table} where ${where}`,
        )
      )[0]?.n,
    );

  async function ownerTurn(convId: string, text: string, steps: FakeStep[]) {
    await services.conversations.addTurn(convId, { text });
    scripts["owner"] = [steps];
    expect(await worker.tick()).toBe(true);
    return must(harness.history.at(-1));
  }

  async function triggerRun(botId: string, steps: FakeStep[]) {
    // A new trigger watches only events stored after it is made, and these
    // tests store their events first. So other tests' triggers are switched
    // off and this one starts from the beginning.
    await core.sql`update triggers set enabled = false where bot_id <> ${botId}`;
    const t = await services.schedules.createTrigger(botId, {
      label: "Groups",
      integration: "line",
      filter: {},
      instruction: "Decide.",
      collectSeconds: 0,
    });
    await core.sql`update triggers set scan_seq = 0 where id = ${t.id}`;
    expect((await triggerTick(ctx)).queued).toHaveLength(1);
    scripts["trigger"] = [steps];
    expect(await worker.tick()).toBe(true);
    return must(harness.history.at(-1));
  }

  async function subscribe(id: string) {
    const keys = testSubscriptionKeys();
    const { id: subId } = await services.push.subscribe(
      {
        endpoint: `https://push.example.test/push/${id}`,
        keys: keys.keys,
        label: "Phone",
      },
      FIRST_ADMIN_ID,
    );
    return { keys, subId };
  }

  /** Lets the after-commit pushes finish. */
  const settle = () => new Promise((r) => setTimeout(r, 200));

  // ------------------------------------------------------------ views

  it("refuses an Image, a TextField and a Button view with component_not_allowed and stores none; malformed Express is syntax; the conversation goes on", async () => {
    const b = await bot();
    const conv = await services.conversations.create(b);
    const s = await ownerTurn(conv.id, "show me", [
      {
        tool: "view_render",
        args: {
          title: "a",
          express: 'root = Image("https://example.test/a.png")',
        },
      },
      {
        tool: "view_render",
        args: { title: "b", express: 'root = TextField("Name")' },
      },
      {
        tool: "view_render",
        args: {
          title: "c",
          express: 'root = Button(t, Event("x"))\nt = Text("hi")',
        },
      },
      { tool: "view_render", args: { title: "d", express: "root = List([a," } },
      { text: "Here it is in text instead." },
    ]);
    expect(s.toolResults.map((r) => r.text)).toEqual([
      "view_invalid:component_not_allowed",
      "view_invalid:component_not_allowed",
      "view_invalid:component_not_allowed",
      "view_invalid:syntax",
    ]);
    expect(await count("views")).toBe(0);
    const calls = await core.sql<{ outcome: string; error_code: string }[]>`
      select outcome, error_code from run_tool_calls where tool = 'view_render'`;
    expect(
      calls.every(
        (c) => c.outcome === "refused" && c.error_code === "view_invalid",
      ),
    ).toBe(true);
    const page = await services.conversations.get(conv.id, {});
    expect(page.turns.at(-1)).toMatchObject({
      role: "bot",
      text: "Here it is in text instead.",
    });
    // The next turn is taken.
    const next = await ownerTurn(conv.id, "thanks", [{ text: "ok" }]);
    expect(next.agent).toBe("owner");
  }, 30_000);

  it("refuses a binding, an Event, a check rule, 301 components and a 13-column table", async () => {
    const b = await bot();
    const conv = await services.conversations.create(b);
    const lists = Array.from({ length: 150 }, (_, i) => `l${i}`);
    const many = [
      `root = List([${lists.slice(0, 100).join(", ")}, more])`,
      `more = List([${lists.slice(100).join(", ")}])`,
      ...lists.map((l, i) => `${l} = List([t${i}])\nt${i} = Text("x")`),
    ].join("\n");
    const cols = `[${Array.from({ length: 13 }, (_, i) => `"c${i}"`).join(", ")}]`;
    const s = await ownerTurn(conv.id, "views", [
      {
        tool: "view_render",
        args: { title: "1", express: "root = Text($/name)" },
      },
      {
        tool: "view_render",
        args: { title: "2", express: 'root = Text("a", variant=Event("x"))' },
      },
      {
        tool: "view_render",
        args: { title: "3", express: 'root = Text("a" ?required)' },
      },
      { tool: "view_render", args: { title: "4", express: many } },
      {
        tool: "view_render",
        args: { title: "5", express: `root = Table(${cols}, [])` },
      },
      { text: "done" },
    ]);
    const texts = s.toolResults.map((r) => r.text);
    expect(texts.every((t) => t.startsWith("view_invalid:"))).toBe(true);
    expect(texts[3]).toBe("view_invalid:too_large");
    expect(texts[4]).toBe("view_invalid:too_large");
    expect(await count("views")).toBe(0);
  }, 30_000);

  it("stores an owner run's view as a view turn, gives it to the next session as one line, and deletes it", async () => {
    const b = await bot();
    const conv = await services.conversations.create(b);
    const s = await ownerTurn(conv.id, "plan?", [
      { tool: "view_render", args: { title: "This week", express: EXAMPLE } },
      { text: "Above is the plan." },
    ]);
    expect(s.toolResults[0]?.isError).toBe(false);
    expect(s.toolResults[0]?.text).toContain("The view is shown to the owner.");
    const viewId = must(items(must(s.toolResults[0]).text)[0])[
      "viewId"
    ] as string;
    const page = await services.conversations.get(conv.id, {});
    const turn = must(page.turns.find((t) => t.role === "view"));
    expect(turn.viewId).toBe(viewId);
    expect(page.views[viewId]).toMatchObject({
      id: viewId,
      botId: b,
      conversationId: conv.id,
      title: "This week",
      format: "a2ui-v0.9-express",
      catalogId: "brokk:view:1",
    });
    expect(JSON.stringify(page.views[viewId]?.messages)).toContain("กินข้าวกับแม่");
    const next = await ownerTurn(conv.id, "and?", [{ text: "ok" }]);
    expect(
      next.imported?.turns.some(
        (t) =>
          t.role === "assistant" && t.text === `[view ${viewId}: This week]`,
      ),
    ).toBe(true);
    const run = await services.runs.get(must(turn.runId));
    expect(run.views).toEqual([
      expect.objectContaining({ id: viewId, title: "This week" }),
    ]);
    await services.views.remove(viewId);
    const after = await services.conversations.get(conv.id, {});
    expect(after.turns.find((t) => t.role === "view")?.viewId).toBeNull();
    await expect(services.views.get(viewId)).rejects.toMatchObject({
      code: "not_found",
    });
  }, 30_000);

  it("shows a timer run's view on its run page and in the bot's view list", async () => {
    const b = await bot();
    await services.schedules.createTimer(b, {
      label: "Morning",
      schedule: { times: ["06:00"], days: null },
      instruction: "Summarize.",
    });
    clock.set(bkk("06:00"));
    expect((await timerTick(ctx)).queued).toHaveLength(1);
    scripts["timer"] = [
      [
        { tool: "view_render", args: { title: "Plan", express: EXAMPLE } },
        { text: "done" },
      ],
    ];
    expect(await worker.tick()).toBe(true);
    const list = await services.views.listForBot(b, {});
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      title: "Plan",
      conversationId: null,
      components: 3,
    });
    const run = await services.runs.get(must(list[0]?.runId));
    expect(run.views.map((v) => v.id)).toEqual([list[0]?.id]);
  }, 30_000);

  // ------------------------------------------------------------ images

  it("gives an image message to the model; the run record holds its type and size and no image data", async () => {
    const b = await bot();
    const img = await event({
      kind: "image",
      body: null,
      mediaRef: "2026/11/19/aa",
    });
    const txt = await event();
    const s = await triggerRun(b, [
      { tool: "view_image", args: { messageId: img } },
      { tool: "view_image", args: { messageId: txt } },
      { tool: "view_image", args: { messageId: "never-seen" } },
      { text: "done" },
    ]);
    expect(s.toolResults[0]?.isError).toBe(false);
    expect(items(must(s.toolResults[0]).text)[0]).toEqual({
      messageId: img,
      contentType: "image/png",
      bytes: PNG.length,
    });
    expect(s.toolResults[1]?.text).toBe("not_image");
    expect(s.toolResults[2]?.text).toBe("unknown_source");
    expect(fetched).toEqual(["2026/11/19/aa"]);
    const rec = await core.sql<{ result: unknown }[]>`
      select result from run_tool_calls where tool = 'view_image' and outcome = 'ok'`;
    expect(rec[0]?.result).toEqual({
      items: [{ messageId: img, contentType: "image/png", bytes: PNG.length }],
    });
    expect(JSON.stringify(rec)).not.toContain(
      Buffer.from(PNG).toString("base64"),
    );
  }, 30_000);

  it("refuses the ninth image of a run with image_limit, and does not offer view_image without read on line", async () => {
    const b = await bot();
    const img = await event({
      kind: "image",
      body: null,
      mediaRef: "2026/11/19/bb",
    });
    const steps: FakeStep[] = Array.from({ length: 9 }, () => ({
      tool: "view_image",
      args: { messageId: img },
    }));
    const s = await triggerRun(b, [...steps, { text: "done" }]);
    expect(s.toolResults.slice(0, 8).every((r) => !r.isError)).toBe(true);
    expect(s.toolResults[8]?.text).toBe("image_limit");

    const other = await bot("noline", []);
    const conv = await services.conversations.create(other);
    const o = await ownerTurn(conv.id, "look", [{ text: "ok" }]);
    expect(o.offered).toContain("brokk_view_render");
    expect(o.offered).not.toContain("brokk_view_image");
  }, 60_000);

  // ------------------------------------------------------------ push

  it("sends one alert push holding the title, the bot's name and the path, not the alert's text; a 410 deletes the subscription", async () => {
    const b = await bot("butler");
    const phone = await subscribe("phone");
    const gone = await subscribe("gone");
    await fake.handle(
      new Request("http://x/fake/gone", {
        method: "POST",
        body: JSON.stringify({ id: "gone" }),
      }),
    );
    const msg = await event({ body: "lunch moved to 13:00" });
    const s = await triggerRun(b, [
      {
        tool: "alert_raise",
        args: {
          title: "Lunch moved",
          text: `${SECRET} alert text`,
          sourceMessageIds: [msg],
        },
      },
      { text: "done" },
    ]);
    expect(s.toolResults[0]?.isError).toBe(false);
    await settle();
    const alertId = must(items(must(s.toolResults[0]).text)[0])[
      "alertId"
    ] as string;
    const i = fake.records.findIndex((r) => r.id === "phone");
    expect(fake.records.filter((r) => r.id === "phone")).toHaveLength(1);
    const payload = JSON.parse(
      decryptPush(must(fake.bodies[i]), phone.keys),
    ) as Record<string, string>;
    expect(payload).toEqual({
      kind: "alert",
      title: "Lunch moved",
      body: "From butler. Open brokk to read it.",
      // Phase 9: a trigger run's alert opens in the bot's conversation.
      url: `/bots/${b}?alert=${alertId}`,
      tag: `alert-${alertId}`,
    });
    expect(JSON.stringify(payload)).not.toContain(SECRET);
    expect(await count("push_subscriptions", `id = '${gone.subId}'`)).toBe(0);
    expect(await count("push_subscriptions", `id = '${phone.subId}'`)).toBe(1);
    const alerts = await services.outputs.alerts({});
    expect(alerts[0]?.title).toBe("Lunch moved");
    // The same endpoint again answers the same id.
    const again = await services.push.subscribe(
      {
        endpoint: "https://push.example.test/push/phone",
        keys: testSubscriptionKeys().keys,
      },
      FIRST_ADMIN_ID,
    );
    expect(again.id).toBe(phone.subId);
    expect((await services.push.list(FIRST_ADMIN_ID)).map((x) => x.id)).toEqual(
      [phone.subId],
    );
  }, 30_000);

  it("sends no push for a muted bot's message or alert, which are still stored, and leaves the bot's version alone", async () => {
    const b = await bot("quiet");
    await subscribe("phone");
    const before = (await services.bots.get(b)).updatedAt;
    clock.advance(60_000);
    const muted = await services.bots.update(b, { muted: true });
    expect(muted.muted).toBe(true);
    expect(muted.updatedAt).toBe(before);
    await expect(services.bots.update(b, { muted: "yes" })).rejects.toThrow();

    const msg = await event({ body: "lunch moved" });
    const steps: FakeStep[] = [
      { tool: "alert_raise", args: { text: "Lunch", sourceMessageIds: [msg] } },
      { tool: "feed_post", args: { text: "A post" } },
    ];
    const s = await triggerRun(b, steps);
    expect(s.toolResults.some((r) => r.isError)).toBe(false);
    const conv = await services.conversations.create(b);
    await ownerTurn(conv.id, "hi", [{ text: "hello" }]);
    await settle();
    expect(fake.records).toHaveLength(0);
    expect(await count("alerts")).toBe(1);

    await services.bots.update(b, { muted: false });
    await ownerTurn(conv.id, "hi", [{ text: "hello again" }]);
    await settle();
    expect(fake.records).toHaveLength(1);
  }, 30_000);

  it("sends one push for ten minutes without a heartbeat, still one at twenty; one per paused trigger, none after a restart", async () => {
    const b = await bot("butler");
    await subscribe("phone");
    for (
      let t = bkk("00:00").getTime();
      t <= bkk("01:00").getTime();
      t += 60_000
    )
      await core.sql`insert into heartbeats (integration, account, at) values ('line', '00000000-0000-4000-8000-000000000001', ${new Date(t).toISOString()}::timestamptz)`;
    const deps = () => ({
      sql: core.sql,
      heartbeats: dbHeartbeatReader(core.sql),
      eventSources: () => ["line"],
      sender,
      disconnectMinutes: 10,
    });
    clock.set(bkk("01:05"));
    expect(await runSystemPushes(deps())).toBe(0);
    clock.set(bkk("01:10"));
    expect(await runSystemPushes(deps())).toBe(1);
    clock.set(bkk("01:20"));
    expect(await runSystemPushes(deps())).toBe(0);
    const disconnects = fake.records.filter(
      (r) => r.topic === "line-disconnect",
    );
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({ urgency: "high", ttl: "3600" });

    // Three failed runs pause the trigger.
    await core.sql`insert into heartbeats (integration, account, at) values ('line', '00000000-0000-4000-8000-000000000001', ${bkk("01:20").toISOString()}::timestamptz)`;
    await services.schedules.createTrigger(b, {
      label: "Groups",
      integration: "line",
      filter: {},
      instruction: "Decide.",
      collectSeconds: 0,
    });
    scripts["trigger"] = [[{ fail: true }], [{ fail: true }], [{ fail: true }]];
    for (let i = 0; i < 3; i++) {
      await event();
      await triggerTick(ctx);
      await worker.tick();
    }
    expect(
      (await services.schedules.listTriggers(b))[0]?.pausedAt,
    ).not.toBeNull();
    expect(await runSystemPushes(deps())).toBe(1);
    expect(await runSystemPushes(deps())).toBe(0);
    // A restart: a new sender and job read the same marks.
    build();
    expect(await runSystemPushes({ ...deps(), sender })).toBe(0);
  }, 60_000);

  // ------------------------------------------------------------ telemetry

  it("leaves a known string in a message, an alert's text, a view's text and an image's neighbour in no exported log, span or metric, and in no push record", async () => {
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
    const fromTelemetry = createRequire(
      createRequire(import.meta.url).resolve("@brokk/telemetry"),
    );
    const { MetricReader } = fromTelemetry("@opentelemetry/sdk-metrics") as {
      MetricReader: new () => {
        collect(): Promise<{ resourceMetrics: unknown }>;
      };
    };
    class Reader extends MetricReader {
      protected async onForceFlush(): Promise<void> {}
      protected async onShutdown(): Promise<void> {}
    }
    const reader = new Reader();
    const telemetry: Telemetry = setupTelemetry({
      serviceName: "brokk-core",
      spanExporter,
      logExporter,
      metricReader: reader as unknown as NonNullable<Opts["metricReader"]>,
    });
    resetOutputInstruments();
    build();
    const write = process.stdout.write.bind(process.stdout);
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
      chunk: unknown,
      ...rest: unknown[]
    ) => {
      exported.push(String(chunk));
      return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write);
    try {
      const b = await bot();
      await subscribe("phone");
      const msg = await event({ body: `${SECRET} message` });
      const img = await event({
        kind: "image",
        body: null,
        mediaRef: "2026/11/19/cc",
      });
      await event({ body: `${SECRET} see the photo for the address` });
      await triggerRun(b, [
        { tool: "view_image", args: { messageId: img } },
        {
          tool: "alert_raise",
          args: {
            title: "Address",
            text: `${SECRET} alert`,
            sourceMessageIds: [msg],
          },
        },
        {
          tool: "view_render",
          args: {
            title: `${SECRET} title`,
            express: `root = Text("${SECRET} view")`,
          },
        },
        {
          tool: "view_render",
          args: { title: "bad", express: `root = Image("${SECRET}")` },
        },
        { text: "done" },
      ]);
      const conv = await services.conversations.create(b);
      await ownerTurn(conv.id, `${SECRET} owner`, [
        {
          tool: "view_render",
          args: { title: "t", express: `root = Text("${SECRET} owner view")` },
        },
        { text: `${SECRET} reply` },
      ]);
      await settle();
      await telemetry.flush();
      const { resourceMetrics } = await reader.collect();
      exported.push(JSON.stringify(resourceMetrics));
    } finally {
      spy.mockRestore();
      await telemetry.shutdown();
      resetOutputInstruments();
    }
    const all = exported.join("\n");
    expect(all).toContain("brokk.views");
    expect(all).toContain("brokk.pushes");
    expect(all).toContain("view.stored");
    expect(all).toContain("image.given");
    expect(all).not.toContain(SECRET);
    expect(fake.records.length).toBeGreaterThan(0);
    expect(JSON.stringify(fake.records)).not.toContain(SECRET);
  }, 60_000);
});
