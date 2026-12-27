// Phase 5 "Done when" lines of lane B against a real PostgreSQL 17, with
// the in-process CalDAV double (caldav-double.ts) in place of brokk-caldav:
// storing a proposal with its source and stamp, approving once, the
// executor's state moves and retries, "already applied" after a lost
// answer, changed_since, an interrupted proposal, retry from the card, the
// hand-off relay card, the routes and the known-string check.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.
// The lines that need the real Radicale are in proposals.radicale.test.ts.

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
import { insertBot } from "../bots/store.js";
import { resetClock, setClock, TestClock } from "../clock.js";
import { RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import type { CaldavAccess } from "../integrations/registry.js";
import { noRunInstruments } from "../observe/instruments.js";
import { buildStamp } from "../outputs/coverage-stamp.js";
import type { RunsContext } from "../runs/context.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { insertRun } from "../runs/queue.js";
import type { Services } from "../services.js";
import { writeRead } from "../tools/integration-read.js";
import { proposeAction } from "../tools/propose.js";
import { ToolError, type ToolRun } from "../tools/types.js";
import { CaldavDouble, EVENTS } from "./caldav-double.js";
import { executeOne, markInterrupted } from "./execute.js";

function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error("missing value");
  return v;
}

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const TZ = "Asia/Bangkok";
const SECRET = "known-secret-นัดลับ-5521";
/** 18 November 2026 in Bangkok. */
const bkk = (hhmm: string, day = 18) =>
  new Date(`2026-11-${day}T${hhmm}:00+07:00`);

describe.skipIf(!adminUrl)("lane B calendar proposals on PostgreSQL 17", () => {
  const database = `brokk_coretest_proposals_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let ctx: RunsContext & { caldav: CaldavAccess };
  let services: Services;
  let double: CaldavDouble;
  let clock: TestClock;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), {
      max: 6,
      applicationName: "brokk-core-proposals-test",
    });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats, platform_state, calendar_items cascade`;
    clock = new TestClock(bkk("10:00"));
    setClock(clock);
    double = new CaldavDouble();
    const config: RunsConfig = {
      ...RUNS_DEFAULTS,
      harnessUrl: "",
      harnessPassword: "",
      workspaceUrl: "",
      workspaceToken: "",
      toolServerUrl: "",
      timeZone: TZ,
    };
    ctx = {
      sql: core.sql,
      config,
      heartbeats: dbHeartbeatReader(core.sql),
      grants: dbGrantReader(core.sql),
      line: undefined,
      integrations: () => ["line", "caldav"],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
      caldav: double.access(),
    };
    services = createServices(ctx);
  });

  afterEach(() => resetClock());

  // ------------------------------------------------------------ helpers

  async function bot(name = "digester"): Promise<string> {
    const id = await insertBot(core.sql, { name, instructions: "Be brief." });
    await core.sql`
        insert into bot_integration_grants (bot_id, integration, capabilities)
        values (${id}, 'line', '{events,read}'), (${id}, 'caldav', '{read,action}')`;
    return id;
  }

  let n = 0;
  async function event(body: string, sentAt = bkk("09:58")) {
    const id = `m${++n}-${randomBytes(3).toString("hex")}`;
    const rows = await core.sql<{ seq: string }[]>`
        insert into events (integration, account, external_id, chat_id, chat_kind, chat_name, sender_id,
          sender_name, from_owner, kind, body, sent_at, stored_at)
        values ('line', '00000000-0000-4000-8000-000000000001', ${id}, 'chat-f', 'group', 'Friends', 's1', 'Somchai', false, 'text',
          ${body}, ${sentAt.toISOString()}::timestamptz, ${sentAt.toISOString()}::timestamptz)
        returning seq`;
    return { seq: Number(rows[0]?.seq), id };
  }

  /** An owner conversation with one turn and its queued run. */
  async function ownerRun(botId: string, text = "add dinner on Saturday") {
    const conv = await services.conversations.create(botId);
    // Phase 9: a bot has one conversation, so the previous test's run there
    // ends first, as a real one would.
    await core.sql`
      update runs set status = 'succeeded', ended_at = now()
      where conversation_id = ${conv.id} and status in ('queued', 'running')`;
    const { runId } = await services.conversations.addTurn(conv.id, {
      text,
    });
    const run: ToolRun = {
      runId,
      botId,
      mode: "owner",
      sessionId: null,
      conversationId: conv.id,
      handoffRequestId: null,
    };
    return { conv, run };
  }

  async function triggerRun(botId: string, seen: { seq: number }[]) {
    const runId = await insertRun(core.sql, { botId, origin: "trigger" });
    await writeRead(core.sql, {
      runId,
      integration: "line",
      source: "batch",
      readName: null,
      from: bkk("09:55").toISOString(),
      to: bkk("10:00").toISOString(),
      messages: seen.map((m) => ({
        seq: m.seq,
        chatId: "chat-f",
        late: false,
      })),
      leftOut: 0,
    });
    const run: ToolRun = {
      runId,
      botId,
      mode: "trigger",
      sessionId: null,
      conversationId: null,
      handoffRequestId: null,
    };
    return run;
  }

  async function propose(run: ToolRun, args: Record<string, unknown>) {
    return core.sql.begin((tx) => proposeAction.run(args, { run, ctx, q: tx }));
  }

  async function refusal(run: ToolRun, args: Record<string, unknown>) {
    try {
      await propose(run, args);
      return undefined;
    } catch (err) {
      return err instanceof ToolError ? err.text : String(err);
    }
  }

  const dinner = (extra: Record<string, unknown> = {}) => ({
    integration: "caldav",
    action: "create_event",
    fields: {
      title: "Dinner with friends",
      allDay: false,
      start: "2026-11-21T19:00:00+07:00",
      end: "2026-11-21T21:00:00+07:00",
      ...extra,
    },
    basis: { ownerRequest: true },
  });

  const execute = () => executeOne({ sql: core.sql, caldav: () => ctx.caldav });

  const row = async (id: string) =>
    must(
      (
        await core.sql<
          Record<string, unknown>[]
        >`select * from requests where id = ${id}`
      )[0],
    );

  const count = async (table: string, where = "true") =>
    Number(
      (
        await core.sql.unsafe<{ n: string }[]>(
          `select count(*) as n from ${table} where ${where}`,
        )
      )[0]?.n,
    );

  async function created(botId: string): Promise<string> {
    const { run } = await ownerRun(botId);
    const out = await propose(run, dinner());
    const id = (out.items[0] as { requestId: string }).requestId;
    await services.proposals.approve(id);
    expect(await execute()).toBe(true);
    expect((await row(id))["state"]).toBe("done");
    return id;
  }

  // ------------------------------------------------------------ store and card

  it("stores a proposal with its card turn, copied source and the run's stamp; nothing is written until approved", async () => {
    const b = await bot();
    const m1 = await event("Dinner on Saturday at 7?", bkk("09:58"));
    const m2 = await event("Sounds good", bkk("09:59"));
    const run = await triggerRun(b, [m1, m2]);
    const out = await propose(run, {
      ...dinner(),
      basis: { messageIds: [m1.id, m2.id] },
    });
    expect(out.note).toBe(
      "Nothing is written until the owner approves the card.",
    );
    const id = (out.items[0] as { requestId: string }).requestId;
    const r = await row(id);
    expect(r).toMatchObject({
      kind: "proposal",
      subject: "caldav",
      action: "create_event",
      state: "proposed",
      conversation_id: null,
    });
    expect((r["after"] as Record<string, unknown>)["collection"]).toBe(EVENTS);
    expect(double.calls).toHaveLength(0);
    expect(double.items.size).toBe(0);

    // The stamp equals the one built from the run's reads.
    const stamp = await buildStamp(core.sql, run.runId, {
      heartbeats: ctx.heartbeats,
      timeZone: TZ,
    });
    expect((r["coverage"] as { lines: unknown[] }).lines).toEqual(stamp.lines);
    const card = await services.proposals.get(id);
    expect(card.approval?.stamp.lines).toEqual(stamp.lines);
    expect(card.approval?.stamp.text).toContain("2 messages in 1 chat");

    // The source is a copy: it stays after the messages are gone.
    await core.sql`delete from events`;
    const again = await services.proposals.get(id);
    expect(again.approval?.source).toMatchObject({
      kind: "messages",
      messages: [
        {
          chatName: "Friends",
          senderName: "Somchai",
          text: "Dinner on Saturday at 7?",
        },
        { text: "Sounds good" },
      ],
    });
    expect(again.approval?.when?.text).toBe(
      "Saturday 21 November 2026, 19:00 to 21:00 (Asia/Bangkok)",
    );
    expect(again.approval?.when?.thai).toBe(
      "วันเสาร์ที่ 21 พฤศจิกายน พ.ศ. 2569 เวลา 19:00 ถึง 21:00 น.",
    );
    expect(again.approval?.when?.relative).toBe(
      "3 days after the message (Wednesday 18 November 2026)",
    );
    // A timer or trigger proposal has no conversation: the Requests page,
    // which lists every kind, is where the owner finds it.
    const listed = await services.requests.list({ state: "proposed" });
    expect(listed.map((c) => c.requestId)).toEqual([id]);
    expect(listed[0]?.approval?.heading).toBe("New event");
    expect((await services.proposals.list({})).map((c) => c.requestId)).toEqual(
      [id],
    );
    expect(await services.requests.list({ kind: "confirmation" })).toHaveLength(
      0,
    );
  });

  it("adds the card to the owner's conversation, and refuses attendees, a Buddhist-era year and an owner's event", async () => {
    const b = await bot();
    const { conv, run } = await ownerRun(b);
    await propose(run, dinner());
    const view = await services.conversations.get(conv.id, {});
    expect(view.turns.map((t) => t.role)).toEqual(["owner", "card"]);
    const cardId = must(view.turns[1]?.requestId);
    expect(view.cards[cardId]?.approval?.heading).toBe("New event");

    expect(await refusal(run, dinner({ attendees: ["a@example.test"] }))).toBe(
      "attendees_refused",
    );
    expect(
      await refusal(run, {
        ...dinner(),
        fields: { title: "Dinner", allDay: true, startDate: "2569-11-21" },
      }),
    ).toBe("date_out_of_range");
    double.addOwnerItem({ itemRef: `${EVENTS}/owner-made.ics`, title: "Mine" });
    expect(
      await refusal(run, {
        integration: "caldav",
        action: "delete_event",
        fields: { itemId: "00000000-0000-4000-8000-00000000abcd" },
        basis: { ownerRequest: true },
      }),
    ).toBe("not_brokk_item");
    expect(await count("requests")).toBe(1);
  });

  it("shows an approval card raised by the second bot during a hand-off in the first bot's conversation", async () => {
    const first = await bot("digester");
    const second = await bot("helper");
    const { conv } = await ownerRun(first, "ask helper to plan dinner");
    const handoff = must(
      (
        await core.sql<{ id: string }[]>`
            insert into requests (kind, subject, action, bot_id, conversation_id, state, after, expires_at)
            values ('confirmation', 'handoff', 'handoff', ${first}, ${conv.id}, 'done',
              ${JSON.stringify({ toBotId: second, toBotName: "helper", task: "plan dinner on Saturday" })}::jsonb,
              ${bkk("10:00", 25).toISOString()}::timestamptz)
            returning id`
      )[0],
    ).id;
    const runId = await insertRun(core.sql, {
      botId: second,
      origin: "handed_task",
      handoffRequestId: handoff,
    });
    const out = await propose(
      {
        runId,
        botId: second,
        mode: "handed_task",
        sessionId: null,
        conversationId: null,
        handoffRequestId: handoff,
      },
      { ...dinner(), basis: { handedTask: true } },
    );
    const id = (out.items[0] as { requestId: string }).requestId;
    expect((await row(id))["relay_conversation_id"]).toBe(conv.id);
    const view = await services.conversations.get(conv.id, {});
    const card = view.turns.find(
      (t) => t.role === "card" && t.requestId === id,
    );
    expect(card).toBeDefined();
    expect(view.cards[id]?.approval?.source).toEqual({
      kind: "handed_task",
      requestId: handoff,
      text: "plan dinner on Saturday",
    });
  });

  // ------------------------------------------------------------ approve and execute

  it("approves once: two approve requests leave one event and the second answers not_proposed", async () => {
    const b = await bot();
    const { run } = await ownerRun(b);
    const id = (
      (await propose(run, dinner())).items[0] as { requestId: string }
    ).requestId;
    const results = await Promise.allSettled([
      services.proposals.approve(id),
      services.proposals.approve(id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected");
    expect((refused as PromiseRejectedResult).reason).toMatchObject({
      code: "not_proposed",
      status: 409,
    });
    expect((await row(id))["state"]).toBe("approved");
    expect(await execute()).toBe(true);
    expect(await execute()).toBe(false);
    expect(double.items.size).toBe(1);
    expect(double.calls).toHaveLength(1);
    const card = await services.proposals.get(id);
    expect(card.state).toBe("done");
    expect(card.approval?.result).toEqual({
      itemRef: `${EVENTS}/brokk-${id}.ics`,
      outcome: "done",
    });
    expect(
      await count(
        "calendar_items",
        `id = '${id}' and state = 'present' and kind = 'event' and created_request_id = '${id}'`,
      ),
    ).toBe(1);
  });

  it("retries a create whose answer was lost and ends done with already_applied, still one event", async () => {
    const b = await bot();
    const { run } = await ownerRun(b);
    const id = (
      (await propose(run, dinner())).items[0] as { requestId: string }
    ).requestId;
    await services.proposals.approve(id);
    double.fail("lost_reply", 1, "create_event");
    expect(await execute()).toBe(true);
    expect(await row(id)).toMatchObject({ state: "approved", attempts: 1 });
    expect(await execute()).toBe(false); // not due for 10 seconds
    clock.advance(10_000);
    expect(await execute()).toBe(true);
    const r = await row(id);
    expect(r).toMatchObject({ state: "done", attempts: 2 });
    expect((r["result"] as Record<string, unknown>)["outcome"]).toBe(
      "already_applied",
    );
    expect(double.items.size).toBe(1);
    expect(await count("calendar_items")).toBe(1);
  });

  it("fails after three unreachable attempts with unavailable; the card's Retry carries it out", async () => {
    const b = await bot();
    const { run } = await ownerRun(b);
    const id = (
      (await propose(run, dinner())).items[0] as { requestId: string }
    ).requestId;
    await services.proposals.approve(id);
    double.fail("upstream_unavailable", 3);
    for (let i = 0; i < 3; i++) {
      expect(await execute()).toBe(true);
      clock.advance(10_000);
    }
    const failed = await services.proposals.get(id);
    expect(failed).toMatchObject({ state: "failed", failure: "unavailable" });
    expect(failed.approval?.attempts).toBe(3);
    expect(failed.failureText).toContain("three attempts");
    await expect(services.proposals.approve(id)).rejects.toMatchObject({
      code: "not_proposed",
    });
    const retried = await services.proposals.retry(id);
    expect(retried.state).toBe("approved");
    await expect(services.proposals.retry(id)).rejects.toMatchObject({
      code: "not_failed",
    });
    expect(await execute()).toBe(true);
    expect(await services.proposals.get(id)).toMatchObject({
      state: "done",
      failure: null,
    });
    expect(double.items.size).toBe(1);
  });

  it("marks a proposal left executing by a restart failed with interrupted, and it can be retried", async () => {
    const b = await bot();
    const { run } = await ownerRun(b);
    const id = (
      (await propose(run, dinner())).items[0] as { requestId: string }
    ).requestId;
    await core.sql`
        update requests set state = 'executing', attempts = 1,
          executing_since = ${bkk("10:00").toISOString()}::timestamptz where id = ${id}`;
    expect(await markInterrupted(core.sql)).toBe(1);
    const card = await services.proposals.get(id);
    expect(card).toMatchObject({ state: "failed", failure: "interrupted" });
    await services.proposals.retry(id);
    expect(await execute()).toBe(true);
    expect((await row(id))["state"]).toBe("done");
  });

  it("shows old and new values for a change to a brokk event, applies it once, and a lost answer ends already_applied", async () => {
    const b = await bot();
    const itemId = await created(b);
    const { run } = await ownerRun(b, "move dinner to 20:00");
    const out = await propose(run, {
      integration: "caldav",
      action: "change_event",
      fields: {
        itemId,
        start: "2026-11-21T20:00:00+07:00",
        end: "2026-11-21T22:00:00+07:00",
      },
      basis: { ownerRequest: true },
    });
    const id = (out.items[0] as { requestId: string }).requestId;
    const card = await services.proposals.get(id);
    expect(card.heading).toBe("Change event");
    expect(card.rows.find((r) => r.label === "When")).toEqual({
      label: "When",
      old: "Saturday 21 November 2026, 19:00 to 21:00 (Asia/Bangkok)",
      new: "Saturday 21 November 2026, 20:00 to 22:00 (Asia/Bangkok)",
    });
    await services.proposals.approve(id);
    double.fail("lost_reply", 1, "change_event");
    expect(await execute()).toBe(true);
    clock.advance(10_000);
    expect(await execute()).toBe(true);
    const r = await row(id);
    expect(r["state"]).toBe("done");
    expect((r["result"] as Record<string, unknown>)["outcome"]).toBe(
      "already_applied",
    );
    const ref = `${EVENTS}/brokk-${itemId}.ics`;
    expect(double.items.get(ref)?.start).toBe("2026-11-21T20:00:00+07:00");
    expect(double.calls.filter((c) => c.name === "change_event")).toHaveLength(
      2,
    );
    // The calendar_items version follows the item.
    const item = must(
      (
        await core.sql<
          { version: string }[]
        >`select version from calendar_items where id = ${itemId}`
      )[0],
    );
    expect(item.version).toBe(double.items.get(ref)?.version);
  });

  it("fails a change with changed_since when the owner edited the event after the proposal, leaving the owner's edit", async () => {
    const b = await bot();
    const itemId = await created(b);
    const { run } = await ownerRun(b, "rename dinner");
    const out = await propose(run, {
      integration: "caldav",
      action: "change_event",
      fields: { itemId, title: "Dinner at Somchai's" },
      basis: { ownerRequest: true },
    });
    const id = (out.items[0] as { requestId: string }).requestId;
    const ref = `${EVENTS}/brokk-${itemId}.ics`;
    double.ownerEdit(ref, { title: "Dinner (owner's title)" });
    await services.proposals.approve(id);
    expect(await execute()).toBe(true);
    const card = await services.proposals.get(id);
    expect(card).toMatchObject({ state: "failed", failure: "changed_since" });
    expect(card.failureText).toContain("ask for a new proposal");
    expect(double.items.get(ref)?.title).toBe("Dinner (owner's title)");
    // A retry fails again the same way.
    await services.proposals.retry(id);
    expect(await execute()).toBe(true);
    expect((await row(id))["failure"]).toBe("changed_since");
  });

  it("deletes a brokk event; a delete whose item the owner removed meanwhile is done with already_applied; a deleted item is not brokk's any more", async () => {
    const b = await bot();
    const itemId = await created(b);
    const ref = `${EVENTS}/brokk-${itemId}.ics`;
    const { run } = await ownerRun(b, "cancel dinner");
    const del = {
      integration: "caldav",
      action: "delete_event",
      fields: { itemId },
      basis: { ownerRequest: true },
    };
    const id = ((await propose(run, del)).items[0] as { requestId: string })
      .requestId;
    expect(
      (await services.proposals.get(id)).rows.find((r) => r.label === "Title"),
    ).toEqual({
      label: "Title",
      old: "Dinner with friends",
      new: null,
    });
    double.items.delete(ref); // the owner removed it
    await services.proposals.approve(id);
    expect(await execute()).toBe(true);
    const r = await row(id);
    expect(r["state"]).toBe("done");
    expect((r["result"] as Record<string, unknown>)["outcome"]).toBe(
      "already_applied",
    );
    expect(
      await count("calendar_items", `id = '${itemId}' and state = 'deleted'`),
    ).toBe(1);
    expect(await refusal(run, del)).toBe("not_brokk_item");
  });

  it("dismisses only a proposed card and expires proposals with Phase 3's job", async () => {
    const b = await bot();
    const { run } = await ownerRun(b);
    const id = (
      (await propose(run, dinner())).items[0] as { requestId: string }
    ).requestId;
    expect((await services.proposals.dismiss(id)).state).toBe("dismissed");
    await expect(services.proposals.dismiss(id)).rejects.toMatchObject({
      code: "not_proposed",
    });
    await expect(
      services.proposals.get("00000000-0000-4000-8000-000000000000"),
    ).rejects.toMatchObject({ code: "not_found" });
    const collections = await services.proposals.collections(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(collections.map((c) => c.id)).toContain(EVENTS);
    double.up = false;
    await expect(
      services.proposals.collections("00000000-0000-4000-8000-000000000001"),
    ).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
    });
  });

  // ------------------------------------------------------------ telemetry

  it("leaves a known string from a message, an event title and notes in no log record, span or stdout line", async () => {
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
      const b = await bot();
      const m = await event(SECRET);
      const run = await triggerRun(b, [m]);
      const out = await propose(run, {
        ...dinner({ title: SECRET, notes: SECRET, location: SECRET }),
        basis: { messageIds: [m.id] },
      });
      const id = (out.items[0] as { requestId: string }).requestId;
      await services.proposals.approve(id);
      double.fail("lost_reply", 1);
      await execute();
      clock.advance(10_000);
      await execute();
      expect((await row(id))["state"]).toBe("done");
      await telemetry.flush();
    } finally {
      spy.mockRestore();
      await telemetry.shutdown();
    }
    expect(exported.length).toBeGreaterThan(0);
    expect(exported.join("\n")).not.toContain(SECRET);
    expect(exported.join("\n")).toContain("proposal.execute");
  });
});
