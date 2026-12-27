// Proposal validation (Phase 5 addendum, "Validation") against the
// in-process CalDAV double, with a scripted query function in place of the
// database: the grant, attendees, declared fields, event and task rules,
// the date range, the target collection, brokk's own items only, the basis
// and an unreachable calendar server.

import { describe, expect, it } from "vitest";
import { RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { memoryGrantReader } from "../integrations/grants.js";
import { noRunInstruments } from "../observe/instruments.js";
import type { RunsContext } from "../runs/context.js";
import { RunEventBus } from "../runs/events.js";
import type { Q } from "../runs/sql.js";
import { ToolError, type ToolRun } from "../tools/types.js";
import {
  CaldavDouble,
  EVENTS,
  OWNER_CALENDAR,
  TASKS,
} from "./caldav-double.js";
import { checkTargetSetting, validateProposal } from "./validate.js";

const BOT = "00000000-0000-4000-8000-0000000000b0";
const ITEM = "00000000-0000-4000-8000-0000000000c1";

type Rows = (values: unknown[]) => unknown[];

/** A query function answering by a piece of each statement's text. */
function fakeQ(answers: Record<string, Rows>): Q {
  const q = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    for (const [piece, rows] of Object.entries(answers))
      if (text.includes(piece)) return Promise.resolve(rows(values));
    return Promise.resolve([]);
  };
  return q as unknown as Q;
}

function setup(
  o: {
    caps?: string[];
    mode?: ToolRun["mode"];
    answers?: Record<string, Rows>;
  } = {},
) {
  const double = new CaldavDouble();
  const config: RunsConfig = {
    ...RUNS_DEFAULTS,
    harnessUrl: "",
    harnessPassword: "",
    workspaceUrl: "",
    workspaceToken: "",
    toolServerUrl: "",
    timeZone: "Asia/Bangkok",
  };
  const ctx = {
    sql: undefined as never,
    config,
    heartbeats: undefined as never,
    grants: memoryGrantReader({
      [BOT]: { caldav: o.caps ?? ["read", "action"] },
    }),
    line: undefined,
    integrations: () => ["line", "caldav"],
    instruments: noRunInstruments,
    bus: new RunEventBus(),
    caldav: double.access(),
  } as RunsContext;
  const run: ToolRun = {
    runId: "00000000-0000-4000-8000-0000000000a0",
    botId: BOT,
    mode: o.mode ?? "owner",
    sessionId: null,
    conversationId: null,
    handoffRequestId: null,
  };
  const q = fakeQ({
    "from runs r": () => [
      { id: "t1", text: "add dinner", created_at: "2026-11-18T03:00:00Z" },
    ],
    ...o.answers,
  });
  const check = async (args: Record<string, unknown>) => {
    try {
      return await validateProposal(args, { run, ctx, q });
    } catch (err) {
      if (err instanceof ToolError) return err.text;
      throw err;
    }
  };
  return { double, check };
}

const soon = new Date(Date.now() + 3 * 86_400_000);
const day = soon.toISOString().slice(0, 10);
const event = (fields: Record<string, unknown>) => ({
  integration: "caldav",
  action: "create_event",
  fields: {
    title: "Dinner",
    allDay: false,
    start: `${day}T19:00:00+07:00`,
    end: `${day}T21:00:00+07:00`,
    ...fields,
  },
  basis: { ownerRequest: true },
});

describe("validateProposal", () => {
  it("refuses an attendee in any case with attendees_refused, before anything else about the fields", async () => {
    const { check } = setup();
    for (const key of [
      "attendees",
      "Attendee",
      "ORGANIZER",
      "invitees",
      "guests",
    ])
      expect(await check(event({ [key]: ["a@example.test"] }))).toBe(
        "attendees_refused",
      );
  });

  it("refuses without the action grant", async () => {
    const { check } = setup({ caps: ["read"] });
    expect(await check(event({}))).toBe("not_granted");
  });

  it("refuses undeclared fields, wrong types and broken event and task rules with bad_input", async () => {
    const { check } = setup();
    expect(await check(event({ colour: "red" }))).toBe("bad_input:colour");
    expect(await check(event({ title: 5 }))).toBe("bad_input:title");
    expect(await check(event({ itemRef: "x" }))).toBe("bad_input:itemRef");
    expect(await check(event({ end: `${day}T18:00:00+07:00` }))).toBe(
      "bad_input:end",
    );
    const later = new Date(soon.getTime() + 15 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    expect(await check(event({ end: `${later}T21:00:00+07:00` }))).toBe(
      "bad_input:end",
    );
    expect(await check(event({ allDay: true }))).toBe("bad_input:start");
    expect(
      await check({
        integration: "caldav",
        action: "create_task",
        fields: { title: "Book", due: `${day}T10:00:00+07:00`, dueDate: day },
        basis: { ownerRequest: true },
      }),
    ).toBe("bad_input:due");
  });

  it("refuses a Buddhist-era year as a Western one with date_out_of_range", async () => {
    const { check } = setup();
    expect(
      await check({
        integration: "caldav",
        action: "create_event",
        fields: { title: "Dinner", allDay: true, startDate: "2569-11-21" },
        basis: { ownerRequest: true },
      }),
    ).toBe("date_out_of_range");
  });

  it("fills in the only writable collection of the kind, and refuses a collection brokk cannot write", async () => {
    const { check } = setup();
    const ok = await check(event({}));
    expect(typeof ok).toBe("object");
    expect((ok as { after: Record<string, unknown> }).after["collection"]).toBe(
      EVENTS,
    );
    expect(await check(event({ collection: OWNER_CALENDAR }))).toBe(
      "unknown_collection",
    );
    expect(await check(event({ collection: TASKS }))).toBe(
      "unknown_collection",
    );
  });

  it("refuses a change or delete of an item with no calendar_items row (an owner's event) with not_brokk_item", async () => {
    const { double, check } = setup();
    double.addOwnerItem({ itemRef: `${EVENTS}/owner-made.ics`, title: "Mine" });
    for (const action of ["change_event", "delete_event"])
      expect(
        await check({
          integration: "caldav",
          action,
          fields: {
            itemId: ITEM,
            ...(action === "change_event" ? { title: "X" } : {}),
          },
          basis: { ownerRequest: true },
        }),
      ).toBe("not_brokk_item");
    expect(
      await check({
        integration: "caldav",
        action: "delete_event",
        fields: { itemId: "not-a-uuid" },
        basis: { ownerRequest: true },
      }),
    ).toBe("not_brokk_item");
  });

  it("reads the item for a change: not_found when gone, no_change when equal, else before and its version", async () => {
    const ref = `${EVENTS}/brokk-${ITEM}.ics`;
    const answers = {
      "from calendar_items": () => [
        {
          id: ITEM,
          kind: "event",
          item_ref: ref,
          state: "present",
          version: '"v1"',
        },
      ],
    };
    const { double, check } = setup({ answers });
    const change = (fields: Record<string, unknown>) => ({
      integration: "caldav",
      action: "change_event",
      fields: { itemId: ITEM, ...fields },
      basis: { ownerRequest: true },
    });
    expect(await check(change({ title: "Later" }))).toBe("not_found");
    double.items.set(ref, {
      ...double.addOwnerItem({
        itemRef: ref,
        title: "Dinner",
        start: `${day}T12:00:00.000Z`,
        end: `${day}T14:00:00.000Z`,
      }),
      brokkItemId: ITEM,
    });
    expect(
      await check(change({ title: "Dinner ", start: `${day}T19:00:00+07:00` })),
    ).toBe("no_change");
    const ok = (await check(change({ title: "Late dinner" }))) as {
      before: Record<string, unknown>;
      itemVersion: string;
      itemId: string;
      after: Record<string, unknown>;
    };
    expect(ok.before["title"]).toBe("Dinner");
    expect(ok.itemVersion).toBe(double.items.get(ref)?.version);
    expect(ok.itemId).toBe(ITEM);
    expect(ok.after).toEqual({ title: "Late dinner" });
  });

  it("checks the basis: none, the owner's request outside an owner run, unseen message ids", async () => {
    const owner = setup();
    expect(await owner.check({ ...event({}), basis: {} })).toBe("no_source");
    expect(
      await owner.check({ ...event({}), basis: { messageIds: ["m-unseen"] } }),
    ).toBe("unknown_source");
    const trigger = setup({ mode: "trigger" });
    expect(await trigger.check(event({}))).toBe("bad_input:basis");
    expect(
      await trigger.check({ ...event({}), basis: { handedTask: true } }),
    ).toBe("bad_input:basis");
    const ok = (await owner.check(event({}))) as { source: { kind: string } };
    expect(ok.source.kind).toBe("owner_turn");
  });

  it("answers integration_unavailable when the calendar server does not answer", async () => {
    const { double, check } = setup();
    double.up = false;
    expect(await check(event({}))).toBe("integration_unavailable");
  });
});

describe("setting_change target check", () => {
  it("accepts brokk's writable collection of the right kind or null, else unknown_collection", async () => {
    const double = new CaldavDouble();
    const ctx = { caldav: double.access() };
    await expect(
      checkTargetSetting(
        ctx,
        "00000000-0000-4000-8000-000000000001",
        "targetCalendar",
        EVENTS,
      ),
    ).resolves.toBeUndefined();
    await expect(
      checkTargetSetting(
        ctx,
        "00000000-0000-4000-8000-000000000001",
        "targetTaskList",
        TASKS,
      ),
    ).resolves.toBeUndefined();
    await expect(
      checkTargetSetting(
        ctx,
        "00000000-0000-4000-8000-000000000001",
        "targetCalendar",
        null,
      ),
    ).resolves.toBeUndefined();
    await expect(
      checkTargetSetting(
        ctx,
        "00000000-0000-4000-8000-000000000001",
        "targetCalendar",
        TASKS,
      ),
    ).rejects.toMatchObject({ code: "unknown_collection" });
    await expect(
      checkTargetSetting(
        ctx,
        "00000000-0000-4000-8000-000000000001",
        "targetCalendar",
        OWNER_CALENDAR,
      ),
    ).rejects.toMatchObject({ code: "unknown_collection" });
  });
});
