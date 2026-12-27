// brokk-freshrss against the Google Reader fake, in one process: mapping,
// polling and its saved position, the guard, health and the one read.

import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ARTICLE_TEXT_MAX,
  CREDENTIALS_FILE,
  FIRST_ACCOUNT,
  FRESHRSS_DECLARATION,
  type IntegrationEvent,
} from "@brokk/integration-api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createGreaderFake,
  GREADER_FAKE_PASSWORD,
  GREADER_FAKE_USER,
  type GreaderFake,
} from "../../../test/fakes/greader-fake.ts";
import { createFreshrssApp, type FreshrssApp } from "./app.js";
import { GreaderClient, GreaderError } from "./greader.js";
import { htmlToText, itemToEvent } from "./mapping.js";

const TOKEN = "a".repeat(64);
const A = FIRST_ACCOUNT;
const B = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";
const P = `/v1/accounts/${A}`;
const BASE = "http://greader.test/api/greader.php";

function clientFor(
  fake: GreaderFake,
  password: string | null = GREADER_FAKE_PASSWORD,
) {
  return new GreaderClient({
    baseUrl: BASE,
    ...(password === null
      ? {}
      : { credentials: { user: GREADER_FAKE_USER, password } }),
    fetch: (url, init) => fake.handle(new Request(url, init)),
  });
}

describe("mapping", () => {
  it("turns HTML into plain text", () => {
    expect(
      htmlToText(
        "<p>One &amp; <b>two</b></p><script>x()</script><ul><li>a</li><li>b</li></ul>Tom&#39;s<br>end",
      ),
    ).toBe("One & two\n- a\n- b\nTom's\nend");
  });

  it("maps an item to an article event in its feed, cutting long text", () => {
    const e = itemToEvent({
      id: "tag:google.com,2005:reader/item/1",
      published: 1_795_300_000,
      title: "Postgres <em>18</em>",
      author: "Ann",
      canonical: [{ href: "https://example.test/pg" }],
      summary: { content: `<p>${"x".repeat(ARTICLE_TEXT_MAX + 50)}</p>` },
      origin: { streamId: "feed/7", title: "DB News" },
    });
    expect(e).toMatchObject({
      integration: "freshrss",
      externalId: "tag:google.com,2005:reader/item/1",
      chatId: "feed/7",
      chatKind: "feed",
      chatName: "DB News",
      senderName: "Ann",
      kind: "article",
      fromOwner: false,
      sentAt: new Date(1_795_300_000_000),
    });
    expect(
      e?.body?.startsWith("Postgres 18\nhttps://example.test/pg\n\nxxx"),
    ).toBe(true);
    expect(e?.body?.length).toBe(ARTICLE_TEXT_MAX);
    expect(itemToEvent({ id: "x" })).toBeUndefined();
  });
});

describe("brokk-freshrss", () => {
  let fake: GreaderFake;
  let dir: string;
  let stored: IntegrationEvent[];
  let beats: number;
  let beatAccounts: string[];
  let app: FreshrssApp;

  function make(password?: string | null): FreshrssApp {
    return createFreshrssApp({
      settings: {
        apiToken: TOKEN,
        stateDir: dir,
        pollSeconds: 3600,
        firstLookbackHours: 24,
      },
      makeClient: () => clientFor(fake, password),
      trialClient: (c) =>
        new GreaderClient({
          baseUrl: BASE,
          credentials: c,
          fetch: (url, init) => fake.handle(new Request(url, init)),
        }),
      // As the events table: a repeated external id is ignored.
      insertEvents: async (events) => {
        for (const e of events)
          if (
            !stored.some(
              (s) => s.externalId === e.externalId && s.account === e.account,
            )
          )
            stored.push(e);
      },
      insertHeartbeat: async (account) => {
        beats += 1;
        beatAccounts.push(account);
      },
    });
  }

  beforeEach(async () => {
    fake = createGreaderFake();
    dir = await mkdtemp(join(tmpdir(), "brokk-freshrss-"));
    stored = [];
    beats = 0;
    beatAccounts = [];
    app = make();
  });

  afterEach(async () => {
    await app.stop();
    await rm(dir, { recursive: true, force: true });
  });

  it("stores new articles once, across pages and polls, and never writes to FreshRSS", async () => {
    fake.add(
      Array.from({ length: 150 }, (_, i) => ({
        feedId: i % 2 ? "feed/1" : "feed/2",
        feedTitle: i % 2 ? "Hacker News" : "Badminton Club",
        title: `Article ${i}`,
        content: `<p>Body ${i}</p>`,
        crawledAt: Date.now() - 60_000 + i,
      })),
    );
    expect(await app.poller(A).poll()).toBe(150);
    expect(stored).toHaveLength(150);
    expect(app.poller(A).health()).toBe("listening");
    // Connected: the minute's heartbeat is written.
    await (app.poller(A) as unknown as { beat(): Promise<void> }).beat();
    expect(beats).toBe(1);
    expect(beatAccounts).toEqual([A]);
    expect(stored.every((e) => e.account === A)).toBe(true);

    // Older than the first look-back: not taken. New ones: taken once.
    fake.add([
      {
        feedId: "feed/1",
        feedTitle: "Hacker News",
        title: "Old",
        content: "old",
        crawledAt: Date.now() - 3 * 86_400_000,
      },
      {
        feedId: "feed/1",
        feedTitle: "Hacker News",
        title: "Fresh",
        content: "<p>fresh</p>",
        crawledAt: Date.now() + 1000,
      },
    ]);
    await app.poller(A).poll();
    expect(stored.map((e) => e.body?.split("\n")[0])).toContain("Fresh");
    expect(stored.map((e) => e.body?.split("\n")[0])).not.toContain("Old");
    expect(stored).toHaveLength(151);
    expect(fake.writes).toEqual([]);
    expect(fake.logins).toBe(1);
  });

  it("refuses a write before it leaves, and counts it", async () => {
    const client = clientFor(fake);
    await expect(
      (
        client as unknown as {
          send(m: string, p: string, i: object): Promise<Response>;
        }
      ).send("POST", "/reader/api/0/edit-tag", {}),
    ).rejects.toEqual(new GreaderError("blocked"));
    expect(client.blockedWrites).toBe(1);
    expect(fake.writes).toEqual([]);
  });

  it("reports a refused API password as needs_login, and the read as not logged in", async () => {
    await app.stop();
    app = make("wrong");
    await app.poller(A).poll();
    expect(app.poller(A).health()).toBe("needs_login");
    const res = await app.server.handle(
      new Request(`http://freshrss.test${P}/reads/subscriptions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ input: {} }),
      }),
    );
    expect(res.status).toBe(503);
  });

  it("declares events and read, and lists the subscriptions", async () => {
    fake.add([
      { feedId: "feed/3", feedTitle: "Thai PBS", title: "a", content: "a" },
    ]);
    const call = (path: string, body?: unknown) =>
      app.server.handle(
        new Request(`http://freshrss.test${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    expect(await (await call("/v1/capabilities")).json()).toEqual(
      FRESHRSS_DECLARATION,
    );
    app.poller(A); // the account's client, signed in by clientFor
    const subs = (await (
      await call(`${P}/reads/subscriptions`, { input: {} })
    ).json()) as { result: { subscriptions: { id: string; title: string }[] } };
    expect(subs.result.subscriptions).toEqual([
      expect.objectContaining({
        id: "feed/3",
        title: "Thai PBS",
        categories: ["News"],
      }),
    ]);
    await app.poller(A).poll();
    expect((await (await call("/v1/health")).json()) as object).toMatchObject({
      state: "listening",
      blockedWrites: 0,
    });
    expect((await (await call(`${P}/health`)).json()) as object).toMatchObject({
      state: "listening",
    });
    // Another account has signed in to nothing.
    expect(
      (await (await call(`/v1/accounts/${B}/health`)).json()) as object,
    ).toMatchObject({ state: "needs_login", lastExchangeAt: null });
    expect(
      (await call(`/v1/accounts/${B}/reads/subscriptions`, { input: {} }))
        .status,
    ).toBe(503);
  });

  it("signs in from the web: checks before saving, keeps the sign-in across restarts, signs out", async () => {
    const call = (path: string, body?: unknown) =>
      app.server.handle(
        new Request(`http://freshrss.test${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    await app.stop();
    app = make(null);
    await app.start();
    expect(app.health(A).state).toBe("needs_login");
    expect(await (await call(`${P}/login`)).json()).toMatchObject({
      state: "idle",
    });

    // A refused key: failed, nothing saved.
    const refused = await call(`${P}/login`, {
      user: GREADER_FAKE_USER,
      password: "wrong",
    });
    expect(await refused.json()).toMatchObject({
      state: "failed",
      error: "refused",
    });
    await expect(
      stat(join(dir, "accounts", A, CREDENTIALS_FILE)),
    ).rejects.toThrow();

    fake.add([{ feedId: "feed/9", feedTitle: "F", title: "t", content: "c" }]);
    const ok = await call(`${P}/login`, {
      user: GREADER_FAKE_USER,
      password: GREADER_FAKE_PASSWORD,
    });
    expect(ok.status).toBe(202);
    expect(await ok.json()).toMatchObject({
      state: "logged_in",
      user: GREADER_FAKE_USER,
    });
    expect(
      (await stat(join(dir, "accounts", A, CREDENTIALS_FILE))).mode & 0o777,
    ).toBe(0o600);
    // Not "needs_login" any more, even before the first poll ends.
    expect(app.poller(A).health()).not.toBe("needs_login");
    await app.poller(A).pollSoon();
    expect(stored).toHaveLength(1);
    expect(app.poller(A).health()).toBe("listening");
    // Connected: the heartbeat is written at once, not at the next minute.
    expect(beats).toBeGreaterThan(0);
    // Signed in already: a second sign-in needs replace.
    expect(
      (
        await call(`${P}/login`, {
          user: GREADER_FAKE_USER,
          password: GREADER_FAKE_PASSWORD,
        })
      ).status,
    ).toBe(409);

    // A restart over the same volume is signed in.
    await app.stop();
    app = make(null);
    await app.start();
    expect(await (await call(`${P}/login`)).json()).toMatchObject({
      state: "logged_in",
      user: GREADER_FAKE_USER,
    });

    // Sign out: forgotten, and needs_login at once.
    expect(await (await call(`${P}/login/cancel`, {})).json()).toMatchObject({
      state: "idle",
    });
    await expect(
      stat(join(dir, "accounts", A, CREDENTIALS_FILE)),
    ).rejects.toThrow();
    expect(app.health(A).state).toBe("needs_login");
    expect(fake.writes).toEqual([]);
  });
  it("keeps each account's sign-in, articles and heartbeats apart", async () => {
    const call = (path: string, body?: unknown) =>
      app.server.handle(
        new Request(`http://freshrss.test${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    await app.stop();
    app = make(null);
    await app.start();
    fake.add([{ feedId: "feed/1", feedTitle: "F", title: "t", content: "c" }]);
    for (const account of [A, B]) {
      const res = await call(`/v1/accounts/${account}/login`, {
        user: GREADER_FAKE_USER,
        password: GREADER_FAKE_PASSWORD,
      });
      expect(res.status).toBe(202);
      await app.poller(account).pollSoon();
    }
    // The same article, once for each account.
    expect(stored.map((e) => e.account).sort()).toEqual([A, B].sort());
    expect(new Set(beatAccounts)).toEqual(new Set([A, B]));
    for (const account of [A, B])
      expect(
        (await stat(join(dir, "accounts", account, CREDENTIALS_FILE))).mode &
          0o777,
      ).toBe(0o600);

    // B signs out: A is untouched.
    await call(`/v1/accounts/${B}/login/cancel`, {});
    await expect(stat(join(dir, "accounts", B))).rejects.toThrow();
    expect(app.health(B).state).toBe("needs_login");
    expect(app.health(A).state).toBe("listening");
    expect(await (await call(`${P}/login`)).json()).toMatchObject({
      state: "logged_in",
    });

    // A restart restores A only.
    await app.stop();
    app = make(null);
    await app.start();
    expect(await (await call(`${P}/login`)).json()).toMatchObject({
      state: "logged_in",
    });
    expect(await (await call(`/v1/accounts/${B}/login`)).json()).toMatchObject({
      state: "idle",
    });
  });

  it("moves a single-account state dir to the first admin's account at start", async () => {
    await app.stop();
    await writeFile(
      join(dir, CREDENTIALS_FILE),
      JSON.stringify({
        user: GREADER_FAKE_USER,
        password: GREADER_FAKE_PASSWORD,
      }),
      { mode: 0o600 },
    );
    await writeFile(
      join(dir, "position.json"),
      JSON.stringify({ newestCrawl: 1 }),
    );
    app = make(null);
    await app.start();
    await expect(stat(join(dir, CREDENTIALS_FILE))).rejects.toThrow();
    await stat(join(dir, "accounts", A, CREDENTIALS_FILE));
    expect(await app.poller(A).readPosition()).toBeDefined();
    expect(app.server).toBeDefined();
    expect(
      await (
        await app.server.handle(
          new Request(`http://freshrss.test${P}/login`, {
            headers: { authorization: `Bearer ${TOKEN}` },
          }),
        )
      ).json(),
    ).toMatchObject({ state: "logged_in", user: GREADER_FAKE_USER });
  });
});
