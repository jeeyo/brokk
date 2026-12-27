// brokk-line's events and heartbeats in PostgreSQL, written with the
// insert-only event-source account. Skipped without BROKK_TEST_DATABASE_URL,
// as Phase 1's database tests are.

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EVENT_SOURCE_ROLE,
  createDb,
  ensureRestrictedAccounts,
  insertEvent,
  insertHeartbeat,
  roleUrl,
  runMigrations,
  type DbClient,
} from "@brokk/db";
import { FIRST_ACCOUNT } from "@brokk/integration-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  adminUrl,
  createTestDatabase,
  hex,
  type TestDatabase,
} from "../../../packages/db/test/helpers.js";
import { createLineApp, type LineApp } from "./app.js";
import {
  FRIEND_MID,
  GROUP_MID,
  OWN_MID,
  ScriptedConnector,
  TEST_TOKEN,
  receive,
  textMessage,
} from "./test-support.js";

const REQUIRED = [
  "integration",
  "external_id",
  "chat_id",
  "chat_kind",
  "sender_id",
  "kind",
  "sent_at",
  "stored_at",
];

describe.skipIf(!adminUrl)("brokk-line with PostgreSQL", () => {
  let testDb: TestDatabase;
  let owner: DbClient;
  let source: DbClient;
  let dir: string;
  let app: LineApp;
  const connector = new ScriptedConnector();

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await runMigrations(testDb.ownerUrl);
    const password = hex();
    await ensureRestrictedAccounts(testDb.ownerUrl, {
      eventSource: password,
      homeProxy: hex(),
    });
    owner = createDb(testDb.ownerUrl, { max: 2 });
    source = createDb(roleUrl(testDb.ownerUrl, EVENT_SOURCE_ROLE, password), {
      max: 2,
    });
    dir = await mkdtemp(join(tmpdir(), "brokk-line-db-"));
    await mkdir(join(dir, "state"));
    await writeFile(join(dir, "state", "authtoken"), "saved-token");
    app = createLineApp({
      settings: {
        apiToken: TEST_TOKEN,
        stateDir: join(dir, "state"),
        mediaDir: join(dir, "media"),
        mediaMaxBytes: 1_000_000,
        recover: "replay",
      },
      connectorFor: () => connector,
      insertEvent: (e) => insertEvent(source.db, e),
      insertHeartbeat: (account) => insertHeartbeat(source.db, "line", account),
      exit: () => {},
    });
    await app.start();
  }, 60_000);

  afterAll(async () => {
    await app?.stop();
    await source?.close();
    await owner?.close();
    await testDb?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("stores every kind of event with every required column, once", async () => {
    const s = connector.session;
    const group = { to: GROUP_MID, toType: "GROUP" };
    s.push(
      receive(textMessage("1", { ...group, text: "สวัสดี" }), 1),
      receive(textMessage("1", { ...group, text: "สวัสดี" }), 2),
      receive(
        textMessage("2", { from: OWN_MID, to: FRIEND_MID }),
        3,
        "SEND_MESSAGE",
      ),
      receive(
        textMessage("3", { ...group, contentType: "IMAGE", text: "" }),
        4,
      ),
      receive(
        textMessage("1", {
          ...group,
          text: "edited",
          contentMetadata: { UPDATED_TIME: "1763366500000" },
        }),
        5,
        "NOTIFIED_EDIT_MESSAGE",
      ),
      {
        revision: 6n,
        type: "NOTIFIED_DESTROY_MESSAGE",
        param1: GROUP_MID,
        param2: "2",
      },
      receive(
        textMessage("4", {
          ...group,
          contentMetadata: { "x-undecryptable": "1" },
        }),
        7,
      ),
    );
    let rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 200; i++) {
      rows =
        await owner.sql`select * from events where integration = 'line' order by seq`;
      if (rows.length >= 6) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(
      rows.map((r) => [r.external_id, r.kind, r.edit_of, r.from_owner]),
    ).toEqual([
      ["1", "text", null, false],
      ["2", "text", null, true],
      ["3", "image", null, false],
      ["1:edit:1763366500000", "text", "1", false],
      ["2:unsend", "unsend", "2", false],
      ["4:unreadable", "unreadable", null, false],
    ]);
    for (const row of rows) {
      for (const c of REQUIRED)
        expect(row[c], `${String(row.external_id)} ${c}`).not.toBeNull();
    }
    expect(rows[0]?.body).toBe("สวัสดี");
    expect(rows[2]?.media_ref).toMatch(/^\d{4}\/\d{2}\/\d{2}\/[0-9a-f]{64}$/);
  });

  it("writes a heartbeat with the database's time", async () => {
    app.liveness.noteExchange();
    const { Heartbeat } = await import("./heartbeat.js");
    const hb = new Heartbeat({
      liveness: app.liveness,
      insert: () => insertHeartbeat(source.db, "line", FIRST_ACCOUNT),
    });
    expect(await hb.tick()).toBe("written");
    const [row] = await owner.sql`
      select count(*)::int as n, max(at) > now() - interval '1 minute' as recent
      from heartbeats where integration = 'line'`;
    expect(row).toMatchObject({ n: 1, recent: true });
  });
});
