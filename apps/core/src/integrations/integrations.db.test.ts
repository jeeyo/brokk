// Phase 2 "Done when" lines of brokk-core against a real PostgreSQL 17:
//   - 1,000 events inserted while brokk-core is stopped are all present
//     after it starts;
//   - an event inserted twice with the same external id is stored once;
//   - with the fake's heartbeats stopped for three minutes of test clock,
//     disconnectedPeriods reports one period of that length and
//     /api/integrations reports `disconnected`;
//   - an image message from the fake has its file on arrival, and
//     fetch_image returns the same bytes;
//   - the LINE read queries return the newest `limit` messages in time order
//     with the right `omitted`, show an edited message once with its latest
//     text, hide an unsent message's text, and refuse a bot without `read`;
//   - a known message text appears in no exported log record, span or
//     stdout line of brokk-core.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { FIRST_ACCOUNT } from "@brokk/integration-api";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  insertEvent,
  insertEvents,
  roleUrl,
  runMigrations,
  type DbClient,
  type NewEvent,
} from "@brokk/db";
import {
  FETCH_IMAGE,
  IntegrationError,
  LINE_DECLARATION,
  LINE_INTEGRATION,
  createIntegrationClient,
  mediaPath,
} from "@brokk/integration-api";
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
  FAKE_PNG,
  createLineFake,
  type LineFake,
} from "../../../../test/fakes/line-fake.ts";
import { resetClock, setClock, TestClock } from "../clock.js";
import { buildTestApp, testConfig } from "../test-support.js";
import {
  dbHeartbeatReader,
  disconnectedPeriods,
  currentState,
} from "./connection.js";
import { GrantError, dbGrantReader } from "./grants.js";
import { LINE_CORE_READS, LineQueries } from "./line-queries.js";
import { Registry } from "./registry.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const TOKEN = "ab".repeat(32);
const SECRET_TEXT = "known-secret-text-ข้อความลับ-4711";

type TelemetryOptions = Parameters<typeof setupTelemetry>[0];
type SpanExporterLike = NonNullable<TelemetryOptions["spanExporter"]>;
type LogExporterLike = NonNullable<TelemetryOptions["logExporter"]>;

function hex(n = 8): string {
  return randomBytes(n).toString("hex");
}

function lineEvent(
  externalId: string,
  sentAt: Date,
  over: Partial<NewEvent> = {},
): NewEvent {
  return {
    integration: LINE_INTEGRATION,
    account: FIRST_ACCOUNT,
    externalId,
    chatId: "chat-a",
    chatKind: "group",
    chatName: "Family",
    senderId: "sender-1",
    senderName: "A",
    kind: "text",
    body: `text of ${externalId}`,
    sentAt,
    ...over,
  };
}

const T0 = Date.parse("2026-11-17T00:00:00Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

describe.skipIf(!adminUrl)("brokk-core integrations on PostgreSQL 17", () => {
  // Not "brokk_test_*": @brokk/db's tests drop databases with that prefix.
  const suffix = hex(4);
  const database = `brokk_coretest_${suffix}`;
  // An insert-only account like brokk_event_source. Its own name, so this
  // file never touches the server-wide restricted accounts that @brokk/db's
  // tests create and drop while running at the same time.
  const sourceRole = `brokk_coretest_source_${suffix}`;
  const sourcePassword = hex(16);
  let admin: DbClient;
  let url: string;
  let core: DbClient;
  let botWithRead: string;
  let botWithoutRead: string;
  let mediaDir: string;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    url = u.toString();
    await runMigrations(url);
    core = createDb(url, { max: 4, applicationName: "brokk-core-test" });
    await core.sql.unsafe(
      `create role ${sourceRole} login password '${sourcePassword}'`,
    );
    await core.sql.unsafe(`grant usage on schema public to ${sourceRole}`);
    await core.sql.unsafe(
      `grant insert on events, heartbeats to ${sourceRole}`,
    );
    const bots = await core.sql<{ id: string; name: string }[]>`
      insert into bots (name, instructions, user_id)
      values ('reader', 'x', '00000000-0000-4000-8000-000000000001'), ('no-read', 'x', '00000000-0000-4000-8000-000000000001') returning id, name`;
    botWithRead = bots.find((b) => b.name === "reader")?.id ?? "";
    botWithoutRead = bots.find((b) => b.name === "no-read")?.id ?? "";
    await core.sql`
      insert into bot_integration_grants (bot_id, integration, capabilities)
      values (${botWithRead}, 'line', '{events,read}'),
             (${botWithoutRead}, 'line', '{events}')`;
    mediaDir = await mkdtemp(join(tmpdir(), "brokk-coretest-media-"));
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.sql.unsafe(`drop role if exists ${sourceRole}`);
    await admin?.close();
    if (mediaDir) await rm(mediaDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await core.sql`delete from events`;
    await core.sql`delete from heartbeats`;
  });

  afterEach(() => resetClock());

  function queries(fetchImage?: (ref: string) => Promise<never>) {
    return new LineQueries({
      sql: core.sql,
      grants: dbGrantReader(core.sql),
      ...(fetchImage ? { fetchImage } : {}),
    });
  }

  it("keeps all 1,000 events inserted while brokk-core is stopped", async () => {
    // brokk-core is not running: no server, registry or query object
    // exists. The event source writes with an insert-only account.
    const source = createDb(roleUrl(url, sourceRole, sourcePassword), {
      max: 1,
    });
    try {
      const batch = Array.from({ length: 1000 }, (_, i) =>
        lineEvent(`m${i}`, new Date(T0 + i * 1000), {
          chatId: `chat-${i % 7}`,
        }),
      );
      for (let i = 0; i < batch.length; i += 250) {
        await insertEvents(source.db, batch.slice(i, i + 250));
      }
      // The account cannot read what it wrote.
      await expect(
        source.sql`select count(*) from events`,
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await source.close();
    }

    // brokk-core starts.
    const { app } = buildTestApp();
    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(200);
    const rows = await core.sql<{ n: number }[]>`
      select count(*)::int as n from events where integration = 'line'`;
    expect(rows[0]?.n).toBe(1000);
    const out = await queries().messagesInWindow(botWithRead, {
      from: at(0).toISOString(),
      to: at(60).toISOString(),
      limit: 1000,
    });
    expect(out.result.messages).toHaveLength(1000);
    expect(out.result.omitted).toBe(0);
    expect(new Set(out.result.messages.map((m) => m.id)).size).toBe(1000);
    expect(out.coverage).toMatchObject({ messages: 1000, chats: 7 });
    await app.close();
  });

  it("stores an event inserted twice with the same external id once", async () => {
    const e = lineEvent("dup-1", at(1));
    await insertEvent(core.db, e);
    await insertEvent(core.db, { ...e, body: "second copy" });
    const rows = await core.sql<{ n: number }[]>`
      select count(*)::int as n from events where external_id = 'dup-1'`;
    expect(rows[0]?.n).toBe(1);
    const out = await queries().messagesInChat(botWithRead, {
      chatId: "chat-a",
      from: at(0).toISOString(),
      to: at(10).toISOString(),
      limit: 10,
    });
    expect(out.result.messages.map((m) => [m.id, m.text])).toEqual([
      ["dup-1", "text of dup-1"],
    ]);
  });

  it("returns the newest `limit` messages in time order and counts the rest", async () => {
    await insertEvents(
      core.db,
      Array.from({ length: 12 }, (_, i) => lineEvent(`n${i}`, at(i))),
    );
    await insertEvent(core.db, lineEvent("other-chat", at(5), { chatId: "b" }));
    const out = await queries().messagesInChat(botWithRead, {
      chatId: "chat-a",
      from: at(0).toISOString(),
      to: at(60).toISOString(),
      limit: 5,
    });
    expect(out.result.messages.map((m) => m.id)).toEqual([
      "n7",
      "n8",
      "n9",
      "n10",
      "n11",
    ]);
    expect(out.result.omitted).toBe(7);
    expect(out.coverage).toMatchObject({ messages: 5, chats: 1 });

    const all = await queries().messagesInWindow(botWithRead, {
      from: at(0).toISOString(),
      to: at(60).toISOString(),
      limit: 1000,
    });
    expect(all.result.messages).toHaveLength(13);
    expect(all.coverage.chats).toBe(2);
  });

  it("shows an edited message once with its latest text, and hides an unsent one's text", async () => {
    await insertEvents(core.db, [
      lineEvent("e1", at(1), { body: "first" }),
      lineEvent("e1:edit:1000", at(2), { body: "second", editOf: "e1" }),
      lineEvent("e1:edit:2000", at(3), { body: "latest", editOf: "e1" }),
      lineEvent("u1", at(4), { body: "regret" }),
      lineEvent("u1:unsend", at(5), {
        kind: "unsend",
        body: null,
        editOf: "u1",
      }),
      lineEvent("x1:unreadable", at(6), { kind: "unreadable", body: null }),
      lineEvent("r1:unreadable", at(7), { kind: "unreadable", body: null }),
      lineEvent("r1", at(7), { body: "readable later" }),
      lineEvent("o1", at(8), { fromOwner: true, mentionsOwner: true }),
    ]);
    const out = await queries().messagesInChat(botWithRead, {
      chatId: "chat-a",
      from: at(0).toISOString(),
      to: at(60).toISOString(),
      limit: 100,
    });
    const view = out.result.messages.map((m) => ({
      id: m.id,
      kind: m.kind,
      text: m.text,
      edited: m.edited,
      unsent: m.unsent,
    }));
    expect(view).toEqual([
      { id: "e1", kind: "text", text: "latest", edited: true, unsent: false },
      { id: "u1", kind: "text", text: null, edited: false, unsent: true },
      {
        id: "x1:unreadable",
        kind: "unreadable",
        text: null,
        edited: false,
        unsent: false,
      },
      {
        id: "r1",
        kind: "text",
        text: "readable later",
        edited: false,
        unsent: false,
      },
      {
        id: "o1",
        kind: "text",
        text: "text of o1",
        edited: false,
        unsent: false,
      },
    ]);
    const own = out.result.messages.find((m) => m.id === "o1");
    expect(own).toMatchObject({ fromOwner: true, mentionsOwner: true });
    expect(out.result.omitted).toBe(0);
  });

  it("lists active chats newest first, counted by sent_at", async () => {
    await insertEvents(core.db, [
      lineEvent("c1", at(1), { chatId: "g1", chatName: "Old name" }),
      lineEvent("c2", at(3), { chatId: "g1", chatName: "New name" }),
      lineEvent("c3", at(2), {
        chatId: "d1",
        chatKind: "direct",
        chatName: "Friend",
      }),
      lineEvent("c1:edit:9", at(9), { chatId: "g1", editOf: "c1" }),
      lineEvent("too-old", at(-10), { chatId: "g2" }),
    ]);
    const out = await queries().chatsActive(botWithRead, {
      since: at(0).toISOString(),
      until: at(60).toISOString(),
    });
    expect(out.result.chats).toEqual([
      {
        chatId: "g1",
        chatKind: "group",
        chatName: "New name",
        messageCount: 2,
        lastSentAt: at(3).toISOString(),
      },
      {
        chatId: "d1",
        chatKind: "direct",
        chatName: "Friend",
        messageCount: 1,
        lastSentAt: at(2).toISOString(),
      },
    ]);
    const direct = await queries().chatsActive(botWithRead, {
      since: at(0).toISOString(),
      chatKind: "direct",
    });
    expect(direct.result.chats.map((c) => c.chatId)).toEqual(["d1"]);
  });

  it("refuses a bot without the read grant, and bad input", async () => {
    const input = {
      from: at(0).toISOString(),
      to: at(1).toISOString(),
      limit: 10,
    };
    await expect(
      queries().messagesInWindow(botWithoutRead, input),
    ).rejects.toBeInstanceOf(GrantError);
    await expect(
      queries().messagesInWindow(randomBytes(16).toString("hex"), input),
    ).rejects.toBeInstanceOf(GrantError);
    for (const [bad, field] of [
      [{ ...input, limit: 1001 }, "limit"],
      [{ ...input, limit: 0 }, "limit"],
      [{ ...input, from: "yesterday" }, "from"],
      [{ ...input, chatKind: "openchat" }, "chatKind"],
      [{ ...input, extra: 1 }, "extra"],
    ] as const) {
      const err = await queries()
        .messagesInWindow(botWithRead, bad)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(IntegrationError);
      expect((err as IntegrationError).code).toBe("bad_input");
      expect((err as IntegrationError).field).toBe(field);
    }
  });

  describe("with the LINE fake", () => {
    let fake: LineFake;
    let registry: Registry;

    beforeEach(() => {
      fake = createLineFake({
        token: TOKEN,
        mediaDir,
        db: core,
        now: () => at(0),
        heartbeatIntervalMs: 0,
      });
      registry = new Registry({
        integrations: [
          {
            name: LINE_INTEGRATION,
            expected: LINE_DECLARATION,
            coreReads: LINE_CORE_READS,
            client: createIntegrationClient({
              baseUrl: "http://brokk-line.example.test:8080",
              token: TOKEN,
              integration: LINE_INTEGRATION,
              fetch: (u, init) => fake.handle(new Request(u, init)),
            }),
          },
        ],
        heartbeats: dbHeartbeatReader(core.sql),
      });
    });

    afterEach(() => fake.close());

    it("reports three minutes without heartbeats as one disconnected period, and /api/integrations as disconnected", async () => {
      const clock = new TestClock(at(0));
      setClock(clock);
      const reader = dbHeartbeatReader(core.sql);

      // A logged-in brokk-line reports "listening"; the fake starts at
      // needs_login like a fresh one.
      await fake.handle(
        new Request("http://line-fake.example.test/fake/state", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: "listening" }),
        }),
      );
      await fake.setHeartbeats(true); // one at 0
      await fake.advance(10 * 60_000); // 1..10
      await fake.setHeartbeats(false);
      await fake.advance(3 * 60_000); // none for three minutes
      clock.set(fake.now());

      const { app, sessionCookie } = buildTestApp(
        testConfig,
        undefined,
        registry,
      );
      const cookie = await sessionCookie();
      const res = await app.inject({
        method: "GET",
        url: "/api/integrations",
        headers: { cookie },
      });
      if (res.statusCode !== 200)
        throw new Error(`status ${res.statusCode}: ${res.body}`);
      const [line] = res.json().integrations;
      expect(line.connection).toBe("disconnected");
      expect(line.disconnectedSince).toBe(at(10).toISOString());

      await fake.setHeartbeats(true); // one at 13
      await fake.advance(2 * 60_000); // 14, 15
      clock.set(fake.now());
      const periods = await disconnectedPeriods(
        reader,
        "line",
        FIRST_ACCOUNT,
        at(0),
        at(15),
      );
      expect(periods).toEqual([
        { from: at(10), to: at(13), ongoing: false, neverConnected: false },
      ]);
      const p = periods[0];
      expect(p && p.to.getTime() - p.from.getTime()).toBe(180_000);
      expect((await currentState(reader, "line", FIRST_ACCOUNT)).state).toBe(
        "connected",
      );

      const after = await app.inject({
        method: "GET",
        url: "/api/integrations",
        headers: { cookie },
      });
      expect(after.json().integrations[0]).toMatchObject({
        connection: "connected",
        service: "listening",
        periods: [
          {
            from: at(10).toISOString(),
            to: at(13).toISOString(),
            ongoing: false,
          },
        ],
      });
      await app.close();
    });

    it("stores an image's file on arrival, and fetch_image returns the same bytes", async () => {
      const [ref] = await fake.play({
        events: [
          {
            externalId: "img-1",
            chatId: "chat-a",
            chatKind: "group",
            senderId: "sender-1",
            kind: "image",
            sentAt: at(1).toISOString(),
          },
        ],
      });
      expect(ref).toBeDefined();
      expect((await stat(mediaPath(mediaDir, ref ?? ""))).size).toBe(
        FAKE_PNG.byteLength,
      );
      const q = new LineQueries({
        sql: core.sql,
        grants: dbGrantReader(core.sql),
        fetchImage: (account, mediaRef) =>
          registry.readBinary(LINE_INTEGRATION, account, FETCH_IMAGE, {
            mediaRef,
          }),
      });
      const listed = await q.messagesInChat(botWithRead, {
        chatId: "chat-a",
        from: at(0).toISOString(),
        to: at(10).toISOString(),
        limit: 10,
      });
      expect(listed.result.messages[0]).toMatchObject({
        id: "img-1",
        kind: "image",
        hasImage: true,
      });
      const image = await q.fetchImage(botWithRead, { messageId: "img-1" });
      expect(Buffer.from(image.bytes)).toEqual(Buffer.from(FAKE_PNG));
      expect(image.contentType).toBe("image/png");

      // Not an image, unknown, or refused.
      await fake.play({
        events: [
          {
            externalId: "txt-1",
            chatId: "chat-a",
            chatKind: "group",
            senderId: "s",
            kind: "text",
            body: "hi",
            sentAt: at(2).toISOString(),
          },
        ],
      });
      for (const messageId of ["txt-1", "missing"]) {
        const err = await q
          .fetchImage(botWithRead, { messageId })
          .catch((e: unknown) => e);
        expect((err as IntegrationError).code).toBe("media_missing");
      }
      await expect(
        q.fetchImage(botWithoutRead, { messageId: "img-1" }),
      ).rejects.toBeInstanceOf(GrantError);
    });

    it("leaves a known message text in no log record, span or stdout line of brokk-core", async () => {
      const exported: string[] = [];
      const spanExporter: SpanExporterLike = {
        export(batch, done) {
          for (const s of batch)
            exported.push(
              JSON.stringify({
                name: s.name,
                attributes: s.attributes,
                events: s.events,
                status: s.status,
              }),
            );
          done({ code: 0 });
        },
        shutdown: async () => {},
      };
      const logExporter: LogExporterLike = {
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
        await fake.play({
          events: [
            {
              externalId: "secret-1",
              chatId: "chat-a",
              chatKind: "group",
              senderId: "sender-1",
              kind: "text",
              body: SECRET_TEXT,
              sentAt: at(1).toISOString(),
            },
          ],
        });
        const out = await queries().messagesInWindow(botWithRead, {
          from: at(0).toISOString(),
          to: at(10).toISOString(),
          limit: 10,
        });
        expect(out.result.messages[0]?.text).toBe(SECRET_TEXT);
        const { app, sessionCookie } = buildTestApp(
          testConfig,
          undefined,
          registry,
        );
        await app.inject({
          method: "GET",
          url: "/api/integrations",
          headers: { cookie: await sessionCookie() },
        });
        await app.close();
        await telemetry.flush();
      } finally {
        spy.mockRestore();
        await telemetry.shutdown();
      }
      expect(exported.length).toBeGreaterThan(0);
      expect(exported.join("\n")).not.toContain(SECRET_TEXT);
    });
  });
});
