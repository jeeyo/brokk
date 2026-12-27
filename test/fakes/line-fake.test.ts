// The LINE fake: the interface tests, login, image fetch and purge without a
// database; the event and heartbeat rows against PostgreSQL when
// BROKK_TEST_DATABASE_URL is set (skipped otherwise, as Phase 1's are).
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  createDb,
  ensureRestrictedAccounts,
  runMigrations,
  type DbClient,
} from "@brokk/db";
import { mediaRefFor, type LoginStatus } from "@brokk/integration-api";
import {
  adminUrl,
  createTestDatabase,
  hex,
  type TestDatabase,
} from "../../packages/db/test/helpers.ts";
import {
  expectErrorBody,
  interfaceTests,
  request,
} from "../../packages/integration-api/test/interface.ts";
import {
  FAKE_PIN,
  FAKE_PNG,
  FAKE_QR_URL,
  connectAsEventSource,
  createLineFake,
  type LineFake,
  type ScriptedEvent,
} from "./line-fake.ts";

/** The first admin's account, the fake's default (Phase 11). */
const A = "/v1/accounts/00000000-0000-4000-8000-000000000001";

const TOKEN = "5a".repeat(32);

function control(fake: LineFake, path: string, body: unknown = {}) {
  return fake.handle(
    new Request(`http://line-fake.example.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function call(fake: LineFake, path: string, body?: unknown) {
  return fake.handle(
    request(path, {
      token: TOKEN,
      ...(body === undefined
        ? {}
        : { method: "POST", body: JSON.stringify(body) }),
    }),
  );
}

describe("line fake without a database", () => {
  let mediaDir: string;
  let fake: LineFake;

  beforeEach(async () => {
    mediaDir = await mkdtemp(join(tmpdir(), "line-fake-"));
    fake = createLineFake({ token: TOKEN, mediaDir, heartbeatIntervalMs: 0 });
  });

  afterEach(async () => {
    fake.close();
    await rm(mediaDir, { recursive: true, force: true });
  });

  interfaceTests("line fake", () => ({
    handle: (r) => fake.handle(r),
    token: TOKEN,
  }));

  it("serves LINE's declaration and reports needs_login when fresh", async () => {
    const d = (await (await call(fake, "/v1/capabilities")).json()) as Record<
      string,
      unknown
    >;
    expect(d).toMatchObject({
      integration: "line",
      capabilities: ["events", "read", "action"],
      purge: true,
      login: "qr",
    });
    const h = (await (await call(fake, `${A}/health`)).json()) as Record<
      string,
      unknown
    >;
    expect(h).toMatchObject({ state: "needs_login", blockedWrites: 0 });
    expect(
      (await control(fake, "/fake/state", { state: "needs_login" })).status,
    ).toBe(200);
    expect(
      ((await (await call(fake, `${A}/health`)).json()) as { state: string })
        .state,
    ).toBe("needs_login");
    expect(
      (await control(fake, "/fake/state", { state: "asleep" })).status,
    ).toBe(400);
  });

  it("logs in: qr, then pin, then logged_in", async () => {
    const started = await call(fake, `${A}/login`, { replace: false });
    expect(started.status).toBe(202);
    expect(started.headers.get("cache-control")).toBe("no-store");
    expect(await started.json()).toMatchObject({
      state: "qr",
      qrUrl: FAKE_QR_URL,
    });
    await expectErrorBody(
      await call(fake, `${A}/login`, {}),
      409,
      "login_in_progress",
    );

    expect((await control(fake, "/fake/login/scan")).status).toBe(200);
    const pin = (await (await call(fake, `${A}/login`)).json()) as LoginStatus;
    expect(pin).toMatchObject({ state: "pin", pin: FAKE_PIN });
    expect(pin.qrUrl).toBeUndefined();

    expect((await control(fake, "/fake/login/confirm")).status).toBe(200);
    const done = (await (await call(fake, `${A}/login`)).json()) as LoginStatus;
    expect(done.state).toBe("logged_in");
    expect(done.pin).toBeUndefined();

    await expectErrorBody(
      await call(fake, `${A}/login`, {}),
      409,
      "already_logged_in",
    );
    expect((await call(fake, `${A}/login`, { replace: true })).status).toBe(
      202,
    );
  });

  it("cancels a login with failed / cancelled", async () => {
    await call(fake, `${A}/login`, {});
    const res = await call(fake, `${A}/login/cancel`, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      state: "failed",
      error: "cancelled",
    });
    expect((await control(fake, "/fake/login/scan")).status).toBe(409);
  });

  it("fetches an image by media ref; 400 for a bad ref, 404 media_missing for an absent one", async () => {
    const ref = mediaRefFor("m-1", new Date("2026-11-17T03:00:00Z"));
    await mkdir(join(mediaDir, "2026", "11", "17"), { recursive: true });
    await writeFile(join(mediaDir, ...ref.split("/")), FAKE_PNG);
    const res = await call(fake, `${A}/reads/fetch_image`, {
      input: { mediaRef: ref },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(FAKE_PNG);

    await expectErrorBody(
      await call(fake, `${A}/reads/fetch_image`, {
        input: { mediaRef: "2026/11/17/../../x" },
      }),
      400,
      "bad_input",
      "mediaRef",
    );
    await expectErrorBody(
      await call(fake, `${A}/reads/fetch_image`, { input: {} }),
      400,
      "bad_input",
      "mediaRef",
    );
    await expectErrorBody(
      await call(fake, `${A}/reads/fetch_image`, {
        input: {
          mediaRef: mediaRefFor("m-2", new Date("2026-11-17T03:00:00Z")),
        },
      }),
      404,
      "media_missing",
    );
  });

  it("purges day directories before the date and leaves that day and later; a purged image answers media_missing", async () => {
    const days = ["2026-11-15", "2026-11-16", "2026-11-17", "2026-11-18"];
    const refs = days.map((d, i) =>
      mediaRefFor(`m-${i}`, new Date(`${d}T12:00:00Z`)),
    );
    for (const ref of refs) {
      await mkdir(join(mediaDir, ...ref.split("/").slice(0, 3)), {
        recursive: true,
      });
      await writeFile(join(mediaDir, ...ref.split("/")), FAKE_PNG);
    }
    const res = await call(fake, "/v1/purge", { before: "2026-11-17" });
    expect(await res.json()).toEqual({ deletedFiles: 2, deletedDays: 2 });
    expect((await readdir(join(mediaDir, "2026", "11"))).sort()).toEqual([
      "17",
      "18",
    ]);
    expect(
      await (await call(fake, "/v1/purge", { before: "2026-11-17" })).json(),
    ).toEqual({
      deletedFiles: 0,
      deletedDays: 0,
    });
    await expectErrorBody(
      await call(fake, `${A}/reads/fetch_image`, {
        input: { mediaRef: refs[0] },
      }),
      404,
      "media_missing",
    );
    expect(
      (
        await call(fake, `${A}/reads/fetch_image`, {
          input: { mediaRef: refs[2] },
        })
      ).status,
    ).toBe(200);
  });

  it("answers 503 no_database for events without a database, and moves its clock", async () => {
    expect((await control(fake, "/fake/events", { events: [] })).status).toBe(
      503,
    );
    const before = fake.now().getTime();
    const res = await control(fake, "/fake/clock", { advanceMs: 180_000 });
    expect(res.status).toBe(200);
    expect(fake.now().getTime() - before).toBeGreaterThanOrEqual(180_000);
  });
});

if (!adminUrl) {
  process.stderr.write(
    "@brokk/fakes: BROKK_TEST_DATABASE_URL is not set; the LINE fake's PostgreSQL tests are skipped.\n",
  );
}

const REQUIRED_COLUMNS = [
  "seq",
  "integration",
  "external_id",
  "chat_id",
  "chat_kind",
  "sender_id",
  "kind",
  "sent_at",
  "stored_at",
  "from_owner",
  "mentions_owner",
] as const;

function scripted(
  i: number,
  extra: Partial<ScriptedEvent> = {},
): ScriptedEvent {
  return {
    externalId: `${1000000 + i}`,
    chatId: "c-group",
    chatKind: "group",
    chatName: "Family",
    senderId: "u-1",
    senderName: "A",
    kind: "text",
    body: `message ${i}`,
    sentAt: "2026-11-17T08:00:00+07:00",
    ...extra,
  };
}

describe.skipIf(!adminUrl)("line fake on PostgreSQL 17", () => {
  let testDb: TestDatabase;
  let owner: DbClient;
  let source: DbClient;
  let mediaDir: string;
  let fake: LineFake;
  const start = new Date("2026-11-17T01:00:00Z");

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await runMigrations(testDb.ownerUrl);
    const eventSource = hex();
    await ensureRestrictedAccounts(testDb.ownerUrl, {
      eventSource,
      homeProxy: hex(),
    });
    owner = createDb(testDb.ownerUrl, {
      max: 1,
      applicationName: "line-fake-test",
    });
    source = connectAsEventSource(testDb.ownerUrl, eventSource);
    mediaDir = await mkdtemp(join(tmpdir(), "line-fake-db-"));
    fake = createLineFake({
      token: TOKEN,
      mediaDir,
      db: source,
      now: () => start,
      heartbeatIntervalMs: 0,
    });
  });

  afterAll(async () => {
    fake?.close();
    await source?.close();
    await owner?.close();
    await testDb?.drop();
    if (mediaDir) await rm(mediaDir, { recursive: true, force: true });
  });

  it("writes events with every required column, including edits, unsend markers and the owner's flags", async () => {
    const res = await control(fake, "/fake/events", {
      events: [
        scripted(1, { fromOwner: true }),
        scripted(2, { mentionsOwner: true, chatKind: "direct", chatId: "u-2" }),
        scripted(3, {
          externalId: "1000001:edit:1763341300000",
          editOf: "1000001",
          body: "edited",
        }),
        scripted(4, {
          externalId: "1000002:unsend",
          kind: "unsend",
          editOf: "1000002",
          body: "x",
        }),
        scripted(5, {
          externalId: "1000005:unreadable",
          kind: "unreadable",
          body: "x",
        }),
        scripted(6, { kind: "sticker", body: "x" }),
      ],
    });
    expect(res.status).toBe(200);
    const rows = await owner.sql<Record<string, unknown>[]>`
      select * from events where integration = 'line' order by seq`;
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      for (const column of REQUIRED_COLUMNS) {
        expect(row[column], column).not.toBeNull();
        expect(row[column], column).not.toBeUndefined();
      }
    }
    expect(
      rows.map((r) => [
        r["external_id"],
        r["kind"],
        r["body"],
        r["from_owner"],
        r["mentions_owner"],
        r["edit_of"],
      ]),
    ).toEqual([
      ["1000001", "text", "message 1", true, false, null],
      ["1000002", "text", "message 2", false, true, null],
      ["1000001:edit:1763341300000", "text", "edited", false, false, "1000001"],
      ["1000002:unsend", "unsend", null, false, false, "1000002"],
      ["1000005:unreadable", "unreadable", null, false, false, null],
      ["1000006", "sticker", null, false, false, null],
    ]);
  });

  it("leaves one row for an event inserted twice with the same external id", async () => {
    await control(fake, "/fake/events", { events: [scripted(1), scripted(1)] });
    const [row] = await owner.sql<{ n: number }[]>`
      select count(*)::int as n from events where external_id = '1000001'`;
    expect(row?.n).toBe(1);
  });

  it("inserts 1,000 events with no brokk-core running, and all 1,000 rows are there", async () => {
    const events = Array.from({ length: 1000 }, (_, i) =>
      scripted(10_000 + i, { chatId: "c-bulk" }),
    );
    expect((await control(fake, "/fake/events", { events })).status).toBe(200);
    const [row] = await owner.sql<{ n: number }[]>`
      select count(*)::int as n from events where chat_id = 'c-bulk'`;
    expect(row?.n).toBe(1000);
    // One commit per event, as brokk-line: slow on a busy disk.
  }, 30_000);

  it("writes an image's file on arrival, and fetch_image returns the same bytes", async () => {
    const res = await control(fake, "/fake/events", {
      events: [scripted(20, { kind: "image", body: null })],
    });
    const { mediaRefs } = (await res.json()) as { mediaRefs: string[] };
    expect(mediaRefs).toHaveLength(1);
    const ref = mediaRefs[0] ?? "";
    const [row] = await owner.sql<{ media_ref: string | null; kind: string }[]>`
      select media_ref, kind from events where external_id = '1000020'`;
    expect(row).toEqual({ media_ref: ref, kind: "image" });
    expect(ref).toBe(mediaRefFor("1000020", fake.now()));
    expect((await stat(join(mediaDir, ...ref.split("/")))).isFile()).toBe(true);
    const image = await call(fake, `${A}/reads/fetch_image`, {
      input: { mediaRef: ref },
    });
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(FAKE_PNG);
  });

  it("writes a heartbeat per minute of test clock while on, and none for three minutes while off", async () => {
    await owner.sql`delete from heartbeats`;
    const t0 = fake.now().getTime();
    expect((await control(fake, "/fake/heartbeats", { on: true })).status).toBe(
      200,
    );
    await control(fake, "/fake/clock", { advanceMs: 2 * 60_000 });
    await control(fake, "/fake/heartbeats", { on: false });
    await control(fake, "/fake/clock", { advanceMs: 3 * 60_000 });
    await control(fake, "/fake/heartbeats", { on: true });
    await control(fake, "/fake/clock", { advanceMs: 60_000 });
    const rows = await owner.sql<{ at: Date }[]>`
      select at from heartbeats where integration = 'line' order by at`;
    // The raw client returns timestamptz as a string, not a Date.
    const minutes = rows.map((r) => (new Date(r.at).getTime() - t0) / 60_000);
    expect(minutes).toEqual([0, 1, 2, 5, 6]);
    const health = (await (await call(fake, `${A}/health`)).json()) as {
      lastExchangeAt: string;
    };
    expect(health.lastExchangeAt).toBe(new Date(t0 + 6 * 60_000).toISOString());
    await control(fake, "/fake/heartbeats", { on: false });
  });

  it("starts writing heartbeats when a login is confirmed", async () => {
    await owner.sql`delete from heartbeats`;
    await call(fake, `${A}/login`, { replace: true });
    await control(fake, "/fake/login/scan");
    await control(fake, "/fake/login/confirm");
    const [row] = await owner.sql<
      { n: number }[]
    >`select count(*)::int as n from heartbeats`;
    expect(row?.n).toBe(1);
    await control(fake, "/fake/reset");
  });
});
