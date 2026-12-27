// brokk-caldav against the real Radicale 3.9.1 of the local stack
// (docker-compose.dev.yaml). Skipped unless BROKK_TEST_RADICALE_URL is set
// (for example http://127.0.0.1:5232); the slow-proxy cases also need
// BROKK_TEST_SLOW_PROXY_URL (http://127.0.0.1:5233).
//
// brokk's collections are fixed names, so these tests add items with new
// proposal ids each run and never need an empty server; "the first start
// creates both" is only seen on a fresh volume (down -v).
import { randomUUID } from "node:crypto";
import {
  IntegrationError,
  FIRST_ACCOUNT,
  createIntegrationClient,
  type CaldavActionItem,
  type AccountClient,
} from "@brokk/integration-api";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { RADICALE_TEST_ACCOUNTS as ACCOUNTS } from "../../../test/fakes/radicale/accounts.js";
import { createCaldavApp, type CaldavApp } from "./app.js";
import { OWNER_PRINCIPAL, SETTINGS, TEST_TOKEN } from "./test-support.js";

// A real Radicale answers some requests slowly (refused ones especially), and
// one test makes many; 5 seconds is too short for it.
vi.setConfig({ testTimeout: 30_000 });

const RADICALE = process.env["BROKK_TEST_RADICALE_URL"]?.replace(/\/+$/, "");
const PROXY = process.env["BROKK_TEST_SLOW_PROXY_URL"]?.replace(/\/+$/, "");

function basic(account: { user: string; password: string }) {
  return `Basic ${Buffer.from(`${account.user}:${account.password}`).toString("base64")}`;
}

function dav(
  account: { user: string; password: string },
  method: string,
  path: string,
  init: { headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  return fetch(`${RADICALE}/${path}`, {
    method,
    headers: { authorization: basic(account), ...init.headers },
    ...(init.body !== undefined ? { body: init.body } : {}),
  });
}

function appFor(base: string, timeoutMs = 5000) {
  const app = createCaldavApp({
    principalOf: OWNER_PRINCIPAL,
    settings: {
      ...SETTINGS,
      radicaleUrl: base,
      timeoutMs,
    },
    credentials: ACCOUNTS.brokk,
  });
  const client = createIntegrationClient({
    baseUrl: "http://caldav.example.test",
    token: TEST_TOKEN,
    integration: "caldav",
    fetch: (url, init) => app.server.handle(new Request(url, init)),
  }).forAccount(FIRST_ACCOUNT);
  return { app, client };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof IntegrationError) return e.code;
    throw e;
  }
  return "ok";
}

const event = (title: string) => ({
  collection: "owner/brokk-events",
  title,
  allDay: false,
  start: "2026-11-21T19:00:00+07:00",
  end: "2026-11-21T21:00:00+07:00",
});

describe.skipIf(!RADICALE)("against Radicale", () => {
  let app: CaldavApp;
  let client: AccountClient;

  beforeAll(async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    // The owner's first request makes the owner's principal (Radicale
    // creates it for an account with W on it).
    const r = await dav(ACCOUNTS.owner, "PROPFIND", "owner/", {
      headers: { depth: "0" },
    });
    expect(r.status).toBe(207);
    ({ app, client } = appFor(RADICALE ?? ""));
    expect(await app.check()).toBe("listening");
  });

  it("has both collections, which a second start does not create again, and the owner's discovery lists them", async () => {
    const mkcols: string[] = [];
    const second = createCaldavApp({
      principalOf: OWNER_PRINCIPAL,
      settings: {
        ...SETTINGS,
        radicaleUrl: RADICALE ?? "",
      },
      credentials: ACCOUNTS.brokk,
      fetch: (input, init) => {
        if (init?.method === "MKCOL") mkcols.push(String(input));
        return fetch(input, init);
      },
    });
    expect(await second.check()).toBe("listening");
    expect(mkcols).toEqual([]);

    const listing = await dav(ACCOUNTS.owner, "PROPFIND", "owner/", {
      headers: { depth: "1" },
    });
    expect(listing.status).toBe(207);
    const xml = await listing.text();
    expect(xml).toContain("/owner/brokk-events/");
    expect(xml).toContain("/owner/brokk-tasks/");
    expect(xml).toContain("brokk events");

    const r = await client.read<{
      collections: { id: string; writable: boolean }[];
    }>("list_collections", {});
    expect(r.collections.slice(0, 2)).toMatchObject([
      { id: "owner/brokk-events", writable: true },
      { id: "owner/brokk-tasks", writable: true },
    ]);
  });

  it("lets brokk write only its collections, read the owner's, and delete neither collection", async () => {
    const cal = `owner/test-${Date.now()}/`;
    const made = await dav(ACCOUNTS.owner, "MKCOL", cal, {
      headers: { "content-type": "application/xml" },
      body: '<?xml version="1.0"?><D:mkcol xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype></D:prop></D:set></D:mkcol>',
    });
    expect(made.status).toBe(201);
    const ics = (uid: string) =>
      `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20261118T000000Z\r\nDTSTART:20261121T100000Z\r\nDTEND:20261121T110000Z\r\nSUMMARY:owner's\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    const ct = { "content-type": "text/calendar; charset=utf-8" };
    expect(
      (
        await dav(ACCOUNTS.owner, "PUT", `${cal}o.ics`, {
          headers: ct,
          body: ics("o-1"),
        })
      ).status,
    ).toBe(201);
    // brokk reads the owner's calendar ...
    const read = await dav(ACCOUNTS.brokk, "GET", `${cal}o.ics`);
    expect(read.status).toBe(200);
    // ... but writing it answers 403.
    expect(
      (
        await dav(ACCOUNTS.brokk, "PUT", `${cal}b.ics`, {
          headers: ct,
          body: ics("b-1"),
        })
      ).status,
    ).toBe(403);
    expect((await dav(ACCOUNTS.brokk, "DELETE", `${cal}o.ics`)).status).toBe(
      403,
    );
    // Nobody deletes a whole collection.
    for (const account of [ACCOUNTS.brokk, ACCOUNTS.owner]) {
      for (const c of ["owner/brokk-events/", "owner/brokk-tasks/"]) {
        const d = await dav(account, "DELETE", c);
        expect(d.status, `${account.user} ${c}`).toBeGreaterThanOrEqual(400);
      }
    }
    expect(
      (
        await dav(ACCOUNTS.brokk, "PROPFIND", "owner/brokk-events/", {
          headers: { depth: "0" },
        })
      ).status,
    ).toBe(207);
    // brokk's own principal is denied.
    expect(
      (
        await dav(ACCOUNTS.brokk, "PROPFIND", "brokk/", {
          headers: { depth: "0" },
        })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("creates once, keeps the owner's edit on a repeat, and refuses a stale change", async () => {
    const p = randomUUID();
    const first = await client.action<CaldavActionItem>(
      "create_event",
      p,
      event("dinner"),
    );
    expect(first.outcome).toBe("done");
    expect(first.item.version).toBeTruthy();
    expect(
      (await client.action("create_event", p, event("dinner"))).outcome,
    ).toBe("already_applied");

    // The owner edits the event in a client.
    const got = await dav(ACCOUNTS.owner, "GET", first.item.itemRef);
    const ownersText = (await got.text()).replace(
      "SUMMARY:dinner",
      "SUMMARY:owner moved it",
    );
    expect(
      (
        await dav(ACCOUNTS.owner, "PUT", first.item.itemRef, {
          headers: {
            "content-type": "text/calendar; charset=utf-8",
            "if-match": got.headers.get("etag") ?? "",
          },
          body: ownersText,
        })
      ).status,
    ).toBe(204);
    expect(
      await codeOf(
        client.action("change_event", randomUUID(), {
          itemRef: first.item.itemRef,
          ifMatch: first.item.version,
          title: "brokk's change",
        }),
      ),
    ).toBe("changed_since");
    const after = await (
      await dav(ACCOUNTS.owner, "GET", first.item.itemRef)
    ).text();
    expect(after).toContain("SUMMARY:owner moved it");
  });

  it("changes once and deletes once; a second delete and an owner's removal are already_applied", async () => {
    const p = randomUUID();
    const made = await client.action<CaldavActionItem>(
      "create_event",
      p,
      event("lunch"),
    );
    const change = {
      itemRef: made.item.itemRef,
      ifMatch: made.item.version,
      title: "late lunch",
    };
    const changed = await client.action<CaldavActionItem>(
      "change_event",
      randomUUID(),
      change,
    );
    expect(changed.outcome).toBe("done");
    expect(
      (await client.action("change_event", randomUUID(), change)).outcome,
    ).toBe("already_applied");
    const del = { itemRef: made.item.itemRef, ifMatch: changed.item.version };
    expect(
      (await client.action("delete_event", randomUUID(), del)).outcome,
    ).toBe("done");
    expect(
      (await client.action("delete_event", randomUUID(), del)).outcome,
    ).toBe("already_applied");

    const q = randomUUID();
    const other = await client.action<CaldavActionItem>(
      "create_event",
      q,
      event("tea"),
    );
    expect(
      (await dav(ACCOUNTS.owner, "DELETE", other.item.itemRef)).status,
    ).toBe(200);
    expect(
      (
        await client.action("delete_event", randomUUID(), {
          itemRef: other.item.itemRef,
          ifMatch: other.item.version,
        })
      ).outcome,
    ).toBe("already_applied");
  });

  it("finds a weekly event that began before the window (the time-range query)", async () => {
    const uid = `weekly-${randomUUID()}`;
    const put = await dav(
      ACCOUNTS.owner,
      "PUT",
      `owner/brokk-events/${uid}.ics`,
      {
        headers: { "content-type": "text/calendar; charset=utf-8" },
        body: `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20261118T000000Z\r\nDTSTART;TZID=Asia/Bangkok:20200106T060000\r\nDTEND;TZID=Asia/Bangkok:20200106T061500\r\nRRULE:FREQ=WEEKLY;BYDAY=MO\r\nSUMMARY:${uid}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
      },
    );
    expect(put.status).toBe(201);
    const r = await client.read<{ events: { title: string; start: string }[] }>(
      "events_between",
      { from: "2026-11-23", to: "2026-11-24" },
    );
    expect(r.events.filter((e) => e.title === uid)).toEqual([
      expect.objectContaining({ start: "2026-11-22T23:00:00.000Z" }),
    ]);
  });
});

describe.skipIf(!RADICALE || !PROXY)("through the slow proxy", () => {
  const rules = (body: unknown) =>
    fetch(`${PROXY}/__proxy/rules`, {
      method: "POST",
      body: JSON.stringify(body),
    });

  it("a create and a change whose answers were lost end already_applied, each written once", async () => {
    await fetch(`${PROXY}/__proxy/reset`, { method: "POST" });
    const { app, client } = appFor(PROXY ?? "", 1000);
    expect(await app.check()).toBe("listening");
    const p = randomUUID();

    await rules([{ method: "PUT", action: "drop_reply", times: 1 }]);
    expect(await codeOf(client.action("create_event", p, event("drop")))).toBe(
      "upstream_unavailable",
    );
    const again = await client.action<CaldavActionItem>(
      "create_event",
      p,
      event("drop"),
    );
    expect(again.outcome).toBe("already_applied");

    await rules([{ method: "PUT", action: "drop_reply", times: 1 }]);
    const change = {
      itemRef: again.item.itemRef,
      ifMatch: again.item.version,
      title: "drop changed",
    };
    expect(
      await codeOf(client.action("change_event", randomUUID(), change)),
    ).toBe("upstream_unavailable");
    expect(
      (await client.action("change_event", randomUUID(), change)).outcome,
    ).toBe("already_applied");
    const text = await (
      await dav(ACCOUNTS.owner, "GET", again.item.itemRef)
    ).text();
    expect(text).toContain("SUMMARY:drop changed");
    expect(text).toContain("SEQUENCE:1\r\n");

    const log = (await (await fetch(`${PROXY}/__proxy/log`)).json()) as {
      method: string;
      action: string;
      upstreamStatus: number | null;
    }[];
    expect(
      log
        .filter((e) => e.method === "PUT")
        .map((e) => [e.action, e.upstreamStatus]),
    ).toEqual([
      ["drop_reply", 201],
      ["pass", 412],
      ["drop_reply", 204],
    ]);
  });

  it("reports connecting while the proxy answers 503", async () => {
    const { app } = appFor(PROXY ?? "", 1000);
    await rules([{ action: "status", status: 503 }]);
    expect(await app.check()).toBe("connecting");
    await rules([]);
    expect(await app.check()).toBe("listening");
  });
});
