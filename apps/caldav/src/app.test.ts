// brokk-caldav's reads, actions and health against the in-memory Radicale
// stand-in (test-support.ts). The real Radicale is radicale.test.ts.
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CALDAV_DECLARATION,
  CREDENTIALS_FILE,
  IntegrationError,
  FIRST_ACCOUNT,
  createIntegrationClient,
  type CaldavActionItem,
  type AccountClient,
} from "@brokk/integration-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { interfaceTests } from "../../../packages/integration-api/test/interface.js";
import { createCaldavApp, type CaldavApp } from "./app.js";
import {
  FakeRadicale,
  CREDENTIALS,
  OWNER_PRINCIPAL,
  SETTINGS,
  TEST_TOKEN,
} from "./test-support.js";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-11-18T03:00:00Z");

let radicale: FakeRadicale;
let app: CaldavApp;
let client: AccountClient;

function setup() {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  radicale = new FakeRadicale();
  app = createCaldavApp({
    principalOf: OWNER_PRINCIPAL,
    settings: SETTINGS,
    credentials: CREDENTIALS,
    fetch: radicale.fetch,
    now: () => NOW,
  });
  client = createIntegrationClient({
    baseUrl: "http://caldav.example.test",
    token: TEST_TOKEN,
    integration: "caldav",
    fetch: (url, init) => app.server.handle(new Request(url, init)),
  }).forAccount(FIRST_ACCOUNT);
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof IntegrationError) {
      return e.field ? `${e.code}:${e.field}` : e.code;
    }
    throw e;
  }
  return "ok";
}

const event = {
  collection: "owner/brokk-events",
  title: "Dinner, with family; at 7",
  allDay: false,
  start: "2026-11-21T19:00:00+07:00",
  end: "2026-11-21T21:00:00+07:00",
  location: "Home",
  notes: "Bring cake",
};

describe("brokk-caldav interface", () => {
  setup();
  interfaceTests("brokk-caldav", () => ({
    handle: (r) => app.server.handle(r),
    token: TEST_TOKEN,
  }));

  it("declares CALDAV_DECLARATION", async () => {
    const root = createIntegrationClient({
      baseUrl: "http://caldav.example.test",
      token: TEST_TOKEN,
      integration: "caldav",
      fetch: (url, init) => app.server.handle(new Request(url, init)),
    });
    expect(await root.capabilities()).toEqual(
      JSON.parse(JSON.stringify(CALDAV_DECLARATION)),
    );
  });
});

describe("collections and health", () => {
  beforeEach(setup);

  it("creates both collections on first start and nothing on the second", async () => {
    expect(app.health().state).toBe("connecting");
    await app.start();
    app.stop();
    expect(app.health().state).toBe("listening");
    expect(app.health().lastExchangeAt).toBe(NOW.toISOString());
    const mkcols = radicale.requests.filter((r) => r.method === "MKCOL");
    expect(mkcols.map((r) => r.path).sort()).toEqual([
      "owner/brokk-events",
      "owner/brokk-tasks",
    ]);
    expect(radicale.collections.get("owner/brokk-events")).toMatchObject({
      displayName: "brokk events",
      components: ["VEVENT"],
    });
    expect(radicale.collections.get("owner/brokk-tasks")?.components).toEqual([
      "VTODO",
    ]);

    const second = createCaldavApp({
      principalOf: OWNER_PRINCIPAL,
      settings: SETTINGS,
      credentials: CREDENTIALS,
      fetch: radicale.fetch,
    });
    await second.start();
    second.stop();
    expect(radicale.requests.filter((r) => r.method === "MKCOL")).toHaveLength(
      2,
    );
    // Every request carries brokk's account.
    expect(
      radicale.requests.every((r) =>
        r.headers["authorization"]?.startsWith("Basic "),
      ),
    ).toBe(true);
  });

  it("stays connecting while a collection cannot be created", async () => {
    radicale.writable = new Set(["owner/brokk-events"]);
    await app.check();
    expect(app.health().state).toBe("connecting");
    radicale.writable.add("owner/brokk-tasks");
    expect(await app.check()).toBe("listening");
  });

  it("reports connecting while Radicale does not answer, and listening again after", async () => {
    await app.check();
    expect(app.health().state).toBe("listening");
    radicale.down = true;
    expect(await app.check()).toBe("connecting");
    expect(await codeOf(client.read("list_collections", {}))).toBe(
      "upstream_unavailable",
    );
    radicale.down = false;
    expect(await app.check()).toBe("listening");
  });

  it("lists every calendar under the owner with brokk and writable marks", async () => {
    await app.check();
    radicale.addCalendar("owner/personal", ["VEVENT", "VTODO"], "Personal");
    radicale.addCalendar("owner/journal", ["VJOURNAL"], "Journal");
    radicale.addCalendar("owner/plain", [], null);
    const r = await client.read<{ collections: unknown[] }>(
      "list_collections",
      {},
    );
    expect(r.collections).toEqual([
      {
        id: "owner/brokk-events",
        name: "brokk events",
        kind: "events",
        brokk: true,
        writable: true,
      },
      {
        id: "owner/brokk-tasks",
        name: "brokk tasks",
        kind: "tasks",
        brokk: true,
        writable: true,
      },
      {
        id: "owner/personal",
        name: "Personal",
        kind: "both",
        brokk: false,
        writable: false,
      },
      {
        id: "owner/plain",
        name: "plain",
        kind: "both",
        brokk: false,
        writable: false,
      },
    ]);
  });
});

describe("create", () => {
  beforeEach(async () => {
    setup();
    await app.check();
  });

  it("creates an event once; a repeat is already_applied and does not overwrite", async () => {
    const first = await client.action<CaldavActionItem>(
      "create_event",
      P1,
      event,
    );
    const ref = `owner/brokk-events/brokk-${P1}.ics`;
    expect(first).toEqual({
      outcome: "done",
      item: {
        itemRef: ref,
        uid: `brokk-${P1}`,
        version: radicale.item(ref)?.etag,
      },
    });
    const text = radicale.item(ref)?.text ?? "";
    expect(text).toContain(`UID:brokk-${P1}\r\n`);
    expect(text).toContain(`X-BROKK-PROPOSAL:${P1}\r\n`);
    expect(text).toContain("DTSTART;TZID=Asia/Bangkok:20261121T190000\r\n");
    expect(text).toContain("SUMMARY:Dinner\\, with family\\; at 7\r\n");
    expect(text).toContain("BEGIN:VTIMEZONE\r\nTZID:Asia/Bangkok\r\n");

    // The owner edits it; the retry finds the item and leaves it alone.
    radicale.putRaw(ref, text.replace("Bring cake", "Owner's own note"));
    const again = await client.action<CaldavActionItem>(
      "create_event",
      P1,
      event,
    );
    expect(again.outcome).toBe("already_applied");
    expect(again.item.version).toBe(radicale.item(ref)?.etag);
    expect(radicale.item(ref)?.text).toContain("Owner's own note");
  });

  it("answers already_applied when the first attempt's answer was lost", async () => {
    radicale.fail("PUT", "lost");
    expect(await codeOf(client.action("create_event", P1, event))).toBe(
      "upstream_unavailable",
    );
    // Radicale stored it before the answer was lost.
    expect(radicale.collections.get("owner/brokk-events")?.items.size).toBe(1);
    const r = await client.action("create_event", P1, event);
    expect(r.outcome).toBe("already_applied");
    expect(radicale.collections.get("owner/brokk-events")?.items.size).toBe(1);
  });

  it("answers internal when the UID exists under another name", async () => {
    radicale.putRaw(
      "owner/brokk-events/other.ics",
      `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:brokk-${P1}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
    );
    expect(await codeOf(client.action("create_event", P1, event))).toBe(
      "internal",
    );
  });

  it("refuses a collection that is not brokk's, and impossible dates", async () => {
    radicale.addCalendar("owner/personal", ["VEVENT"], "Personal");
    expect(
      await codeOf(
        client.action("create_event", P1, {
          ...event,
          collection: "owner/personal",
        }),
      ),
    ).toBe("bad_input:collection");
    expect(
      await codeOf(
        client.action("create_event", P1, {
          ...event,
          collection: "owner/brokk-tasks",
        }),
      ),
    ).toBe("bad_input:collection");
    expect(
      await codeOf(
        client.action("create_event", P1, { ...event, end: event.start }),
      ),
    ).toBe("bad_input:end");
    expect(
      await codeOf(
        client.action("create_event", P1, {
          collection: event.collection,
          title: "x",
          allDay: true,
        }),
      ),
    ).toBe("bad_input:startDate");
    expect(
      await codeOf(
        client.action("create_event", P1, { ...event, attendee: "a" }),
      ),
    ).toBe("bad_input:attendee");
    expect(radicale.requests.filter((r) => r.method === "PUT")).toHaveLength(0);
  });

  it("creates an all-day event with an exclusive end, and a task", async () => {
    await client.action("create_event", P1, {
      collection: "owner/brokk-events",
      title: "Trip",
      allDay: true,
      startDate: "2026-11-21",
      endDate: "2026-11-23",
    });
    const text = radicale.item(`owner/brokk-events/brokk-${P1}.ics`)?.text;
    expect(text).toContain("DTSTART;VALUE=DATE:20261121\r\n");
    expect(text).toContain("DTEND;VALUE=DATE:20261124\r\n");
    expect(text).not.toContain("VTIMEZONE");

    await client.action("create_task", P2, {
      collection: "owner/brokk-tasks",
      title: "Pay the bill",
      dueDate: "2026-11-30",
    });
    const task = radicale.item(`owner/brokk-tasks/brokk-${P2}.ics`)?.text;
    expect(task).toContain("BEGIN:VTODO\r\n");
    expect(task).toContain("DUE;VALUE=DATE:20261130\r\n");
    expect(task).toContain("STATUS:NEEDS-ACTION\r\n");
  });
});

describe("change and delete", () => {
  const ref = `owner/brokk-events/brokk-${P1}.ics`;
  let version: string;

  beforeEach(async () => {
    setup();
    await app.check();
    const r = await client.action<CaldavActionItem>("create_event", P1, event);
    version = r.item.version ?? "";
    // The owner's client adds an alarm, which brokk must keep.
    const text = radicale.item(ref)?.text ?? "";
    version = radicale.putRaw(
      ref,
      text.replace(
        "END:VEVENT",
        "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT",
      ),
    );
  });

  it("applies a change once, keeping the alarm and raising SEQUENCE", async () => {
    const fields = {
      itemRef: ref,
      ifMatch: version,
      title: "Dinner moved",
      start: "2026-11-21T20:00:00+07:00",
      location: "",
    };
    const r = await client.action<CaldavActionItem>("change_event", P2, fields);
    expect(r.outcome).toBe("done");
    expect(r.item.version).toBe(radicale.item(ref)?.etag);
    const text = radicale.item(ref)?.text ?? "";
    expect(text).toContain("SUMMARY:Dinner moved\r\n");
    expect(text).toContain("DTSTART;TZID=Asia/Bangkok:20261121T200000\r\n");
    // Only the start moved: the length (two hours) is kept.
    expect(text).toContain("DTEND;TZID=Asia/Bangkok:20261121T220000\r\n");
    expect(text).not.toContain("LOCATION");
    expect(text).toContain("DESCRIPTION:Bring cake\r\n");
    expect(text).toContain("SEQUENCE:1\r\n");
    expect(text).toContain("BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M");
    expect(text.match(/BEGIN:VTIMEZONE/g)).toHaveLength(1);

    // The answer was lost; the retry (old ifMatch) finds it applied.
    const again = await client.action("change_event", P2, fields);
    expect(again.outcome).toBe("already_applied");
    expect(radicale.item(ref)?.text).toBe(text);
  });

  it("answers changed_since when the owner changed it, and leaves the owner's edit", async () => {
    const owners = (radicale.item(ref)?.text ?? "").replace(
      "SUMMARY:Dinner\\, with family\\; at 7",
      "SUMMARY:Owner's title",
    );
    radicale.putRaw(ref, owners);
    expect(
      await codeOf(
        client.action("change_event", P2, {
          itemRef: ref,
          ifMatch: version,
          title: "Brokk's title",
        }),
      ),
    ).toBe("changed_since");
    expect(radicale.item(ref)?.text).toBe(owners);
  });

  it("answers changed_since when a write races in between the read and the PUT", async () => {
    const original = radicale.fetch;
    let raced = false;
    const racing = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (!raced && init?.method === "PUT") {
        raced = true;
        radicale.putRaw(
          ref,
          (radicale.item(ref)?.text ?? "").replace("Bring cake", "Raced"),
        );
      }
      return original(input, init);
    };
    const raceApp = createCaldavApp({
      principalOf: OWNER_PRINCIPAL,
      settings: SETTINGS,
      credentials: CREDENTIALS,
      fetch: racing,
      now: () => NOW,
    });
    const r = await codeOf(
      raceApp.server
        .handle(
          new Request(
            `http://caldav.example.test/v1/accounts/${FIRST_ACCOUNT}/actions/change_event`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${TEST_TOKEN}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                proposalId: P2,
                fields: { itemRef: ref, ifMatch: version, title: "Brokk's" },
              }),
            },
          ),
        )
        .then(async (res) => {
          if (!res.ok) {
            const b = (await res.json()) as { error: "changed_since" };
            throw new IntegrationError(b.error);
          }
        }),
    );
    expect(r).toBe("changed_since");
    expect(radicale.item(ref)?.text).toContain("Raced");
  });

  it("answers not_found for a missing item and bad_input outside brokk's collections", async () => {
    radicale.removeRaw(ref);
    expect(
      await codeOf(
        client.action("change_event", P2, {
          itemRef: ref,
          ifMatch: version,
          title: "x",
        }),
      ),
    ).toBe("not_found");
    radicale.addCalendar("owner/personal", ["VEVENT"], "Personal");
    expect(
      await codeOf(
        client.action("delete_event", P2, {
          itemRef: "owner/personal/x.ics",
          ifMatch: '"1"',
        }),
      ),
    ).toBe("bad_input:itemRef");
    expect(
      await codeOf(
        client.action("delete_event", P2, {
          itemRef: `owner/brokk-tasks/brokk-${P1}.ics`,
          ifMatch: '"1"',
        }),
      ),
    ).toBe("bad_input:itemRef");
  });

  it("deletes once; a repeat or an item the owner removed is already_applied; a changed one is refused", async () => {
    const fields = { itemRef: ref, ifMatch: version };
    expect((await client.action("delete_event", P2, fields)).outcome).toBe(
      "done",
    );
    expect(radicale.item(ref)).toBeUndefined();
    expect((await client.action("delete_event", P2, fields)).outcome).toBe(
      "already_applied",
    );

    const r = await client.action<CaldavActionItem>("create_event", P1, event);
    radicale.putRaw(ref, `${radicale.item(ref)?.text ?? ""}`);
    expect(
      await codeOf(
        client.action("delete_event", P2, {
          itemRef: ref,
          ifMatch: r.item.version,
        }),
      ),
    ).toBe("changed_since");
    expect(radicale.item(ref)).toBeDefined();
  });

  it("changes a task to completed", async () => {
    const t = await client.action<CaldavActionItem>("create_task", P2, {
      collection: "owner/brokk-tasks",
      title: "Pay",
      due: "2026-11-30T17:00:00+07:00",
    });
    const r = await client.action("change_task", P1, {
      itemRef: t.item.itemRef,
      ifMatch: t.item.version,
      completed: true,
    });
    expect(r.outcome).toBe("done");
    const text = radicale.item(t.item.itemRef)?.text ?? "";
    expect(text).toContain("STATUS:COMPLETED\r\n");
    expect(text).toMatch(/COMPLETED:\d{8}T\d{6}Z\r\n/);
    expect(text).toContain("DUE;TZID=Asia/Bangkok:20261130T170000\r\n");
  });
});

describe("reads", () => {
  beforeEach(async () => {
    setup();
    await app.check();
    radicale.addCalendar("owner/personal", ["VEVENT", "VTODO"], "Personal");
  });

  it("expands a weekly event that began before the window, and sorts by start", async () => {
    radicale.putRaw(
      "owner/personal/weekly.ics",
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:weekly-1",
        "DTSTAMP:20260101T000000Z",
        "DTSTART;TZID=Asia/Bangkok:20261007T180000",
        "DTEND;TZID=Asia/Bangkok:20261007T190000",
        "RRULE:FREQ=WEEKLY",
        "SUMMARY:Football",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
    await client.action("create_event", P1, event);
    const r = await client.read<{
      events: { title: string; start: string; recurring: boolean }[];
    }>("events_between", { from: "2026-11-18", to: "2026-11-25" });
    expect(r.events.map((e) => [e.title, e.start, e.recurring])).toEqual([
      ["Football", "2026-11-18T11:00:00.000Z", true],
      ["Dinner, with family; at 7", "2026-11-21T12:00:00.000Z", false],
      ["Football", "2026-11-25T11:00:00.000Z", true],
    ]);
    expect(
      await codeOf(
        client.read("events_between", { from: "2026-11-18", to: "2027-02-01" }),
      ),
    ).toBe("bad_input:to");
    expect(
      await codeOf(
        client.read("events_between", {
          from: "2026-11-18",
          to: "2026-11-19",
          collection: "owner/nope",
        }),
      ),
    ).toBe("bad_input:collection");
  });

  it("answers busy_on_day with timed and all-day events", async () => {
    await client.action("create_event", P1, event);
    await client.action("create_event", P2, {
      collection: "owner/brokk-events",
      title: "Holiday",
      allDay: true,
      startDate: "2026-11-20",
      endDate: "2026-11-22",
    });
    const r = await client.read("busy_on_day", { date: "2026-11-21" });
    expect(r).toEqual({
      date: "2026-11-21",
      busy: [
        {
          from: "2026-11-21T12:00:00.000Z",
          to: "2026-11-21T14:00:00.000Z",
          title: "Dinner, with family; at 7",
          collection: "owner/brokk-events",
        },
      ],
      allDay: [{ title: "Holiday", collection: "owner/brokk-events" }],
    });
  });

  it("lists open tasks by due, those without one last, and gets one item whole", async () => {
    const long = "n".repeat(3000);
    await client.action("create_task", P1, {
      collection: "owner/brokk-tasks",
      title: "Later",
      dueDate: "2026-12-01",
      notes: long,
    });
    await client.action("create_task", P2, {
      collection: "owner/brokk-tasks",
      title: "Sooner",
      due: "2026-11-20T09:00:00+07:00",
    });
    radicale.putRaw(
      "owner/personal/t.ics",
      "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:t\r\nSUMMARY:No date\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
    );
    radicale.putRaw(
      "owner/personal/done.ics",
      "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:d\r\nSUMMARY:Done\r\nSTATUS:COMPLETED\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
    );
    const r = await client.read<{
      tasks: { title: string; notes: string | null; brokkItemId: string }[];
    }>("open_tasks", { limit: 10 });
    expect(r.tasks.map((t) => t.title)).toEqual(["Sooner", "Later", "No date"]);
    expect(r.tasks[1]?.notes).toHaveLength(2000);
    expect(r.tasks[1]?.brokkItemId).toBe(P1);
    expect(
      (await client.read<{ tasks: unknown[] }>("open_tasks", { limit: 1 }))
        .tasks,
    ).toHaveLength(1);
    expect(await codeOf(client.read("open_tasks", { limit: 0 }))).toBe(
      "bad_input:limit",
    );

    const ref = `owner/brokk-tasks/brokk-${P1}.ics`;
    const got = await client.read<{ item: Record<string, unknown> }>(
      "get_item",
      { itemRef: ref },
    );
    expect(got.item).toMatchObject({
      itemRef: ref,
      brokkItemId: P1,
      collection: "owner/brokk-tasks",
      kind: "task",
      title: "Later",
      dueDate: "2026-12-01",
      due: null,
      completed: false,
      allDay: null,
      version: radicale.item(ref)?.etag,
    });
    expect(got.item["notes"]).toHaveLength(3000);
    expect(
      await codeOf(
        client.read("get_item", { itemRef: "owner/brokk-tasks/none.ics" }),
      ),
    ).toBe("not_found");
    expect(
      await codeOf(client.read("get_item", { itemRef: "brokk/x/y.ics" })),
    ).toBe("bad_input:itemRef");
  });
});

describe("the web sign-in", () => {
  it("starts needing a sign-in, checks the account before saving it, keeps it across restarts, and signs out", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dir = await mkdtemp(join(tmpdir(), "brokk-caldav-"));
    try {
      const fake = new FakeRadicale();
      const make = () =>
        createCaldavApp({
          principalOf: OWNER_PRINCIPAL,
          settings: { ...SETTINGS, stateDir: dir },
          fetch: fake.fetch,
          now: () => NOW,
        });
      let a = make();
      const call = (path: string, body?: unknown) =>
        a.server.handle(
          new Request(`http://caldav.example.test${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: {
              authorization: `Bearer ${TEST_TOKEN}`,
              "content-type": "application/json",
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
      await a.start();
      expect(a.health().state).toBe("needs_login");
      // Signed out: nothing is sent to Radicale.
      expect(fake.requests).toHaveLength(0);

      fake.fail("PROPFIND", { status: 401 });
      expect(
        await (
          await call(`/v1/accounts/${FIRST_ACCOUNT}/login`, CREDENTIALS)
        ).json(),
      ).toMatchObject({ state: "failed", error: "refused" });
      await expect(
        stat(join(dir, "accounts", FIRST_ACCOUNT, CREDENTIALS_FILE)),
      ).rejects.toThrow();

      expect(
        await (
          await call(`/v1/accounts/${FIRST_ACCOUNT}/login`, CREDENTIALS)
        ).json(),
      ).toMatchObject({ state: "logged_in", user: "brokk" });
      // The sign-in answers after the first check: health is current at once.
      expect(a.health().state).toBe("listening");
      a.stop();

      a = make();
      await a.start();
      expect(a.health().state).toBe("listening");
      expect(
        await (await call(`/v1/accounts/${FIRST_ACCOUNT}/login`)).json(),
      ).toMatchObject({
        state: "logged_in",
        user: "brokk",
      });

      expect(
        await (
          await call(`/v1/accounts/${FIRST_ACCOUNT}/login/cancel`, {})
        ).json(),
      ).toMatchObject({ state: "idle" });
      expect(a.health().state).toBe("needs_login");
      await expect(
        stat(join(dir, "accounts", FIRST_ACCOUNT, CREDENTIALS_FILE)),
      ).rejects.toThrow();
      a.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("keeps each account under its own principal, and signs one out alone", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const B = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
    const dir = await mkdtemp(join(tmpdir(), "brokk-caldav-"));
    try {
      const fake = new FakeRadicale();
      fake.principals.add("ann");
      fake.writable.add("ann/brokk-events");
      fake.writable.add("ann/brokk-tasks");
      fake.addCalendar("ann/personal", ["VEVENT"], "Ann's");
      // Each user works under their own principal (the default).
      const a = createCaldavApp({
        settings: { ...SETTINGS, stateDir: dir },
        fetch: fake.fetch,
        now: () => NOW,
      });
      const root = createIntegrationClient({
        baseUrl: "http://caldav.example.test",
        token: TEST_TOKEN,
        integration: "caldav",
        fetch: (url, init) => a.server.handle(new Request(url, init)),
      });
      await a.start();
      const first = root.forAccount(FIRST_ACCOUNT);
      const second = root.forAccount(B);
      expect(
        await first.startLogin(false, { user: "owner", password: "x" }),
      ).toMatchObject({ state: "logged_in" });
      expect(
        await second.startLogin(false, { user: "ann", password: "y" }),
      ).toMatchObject({ state: "logged_in" });
      expect(a.health(B).state).toBe("listening");

      const ids = async (c: typeof first) =>
        (
          (await c.read("list_collections", {})) as {
            collections: { id: string }[];
          }
        ).collections.map((x) => x.id);
      expect(await ids(first)).toEqual([
        "owner/brokk-events",
        "owner/brokk-tasks",
      ]);
      expect(await ids(second)).toEqual([
        "ann/brokk-events",
        "ann/brokk-tasks",
        "ann/personal",
      ]);
      // One account cannot name another's collection.
      expect(
        await codeOf(
          first.action("create_event", P1, {
            ...event,
            collection: "ann/brokk-events",
          }),
        ),
      ).toBe("bad_input:collection");

      // B signs out: A is untouched, and B's sign-in is gone from the volume.
      await second.cancelLogin();
      expect(a.health(B).state).toBe("needs_login");
      expect(await codeOf(second.read("list_collections", {}))).toBe(
        "not_logged_in",
      );
      await expect(stat(join(dir, "accounts", B))).rejects.toThrow();
      expect(a.health(FIRST_ACCOUNT).state).toBe("listening");
      a.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("moves a single-account sign-in to the first admin's account at start", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const dir = await mkdtemp(join(tmpdir(), "brokk-caldav-"));
    try {
      await writeFile(
        join(dir, CREDENTIALS_FILE),
        JSON.stringify(CREDENTIALS),
        {
          mode: 0o600,
        },
      );
      const a = createCaldavApp({
        principalOf: OWNER_PRINCIPAL,
        settings: { ...SETTINGS, stateDir: dir },
        fetch: new FakeRadicale().fetch,
        now: () => NOW,
      });
      await a.start();
      a.stop();
      expect(a.health(FIRST_ACCOUNT).state).toBe("listening");
      await expect(stat(join(dir, CREDENTIALS_FILE))).rejects.toThrow();
      await stat(join(dir, "accounts", FIRST_ACCOUNT, CREDENTIALS_FILE));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
