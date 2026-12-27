// The database lines of the Phase 1 "Done when", against a real PostgreSQL 17.
// Skipped, with a notice, when BROKK_TEST_DATABASE_URL is not set.
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  EVENT_SOURCE_ROLE,
  FIRST_ADMIN_ID,
  sessions,
  HOME_PROXY_ROLE,
  createDb,
  ensureRestrictedAccounts,
  insertEvent,
  insertEvents,
  insertHeartbeat,
  ping,
  roleUrl,
  runMigrations,
  type DbClient,
  type NewEvent,
} from "../src/index.js";
import {
  adminUrl,
  createTestDatabase,
  expectRefused,
  expectViewWriteRefused,
  hex,
  type TestDatabase,
} from "./helpers.js";

const TABLES = [
  "events",
  "heartbeats",
  "bots",
  "integrations",
  "bot_integration_grants",
  "sessions",
  // Phase 3 (migration 0004)
  "platform_state",
  "timers",
  "timer_marks",
  "triggers",
  // Phase 13 (migration 0018)
  "watches",
  "watch_items",
  "batches",
  "batch_events",
  "runs",
  "run_tool_calls",
  "run_reads",
  "wrong_marks",
  "conversations",
  "conversation_turns",
  "conversation_checkpoints",
  "requests",
  "feed_posts",
  "alerts",
  // Sending on LINE (migration 0020)
  "bot_line_send_chats",
  "line_sent_messages",
  // Phase 4 (migration 0005)
  "memory_pages",
  // Phase 5 (migration 0006)
  "calendar_items",
  // Phase 6 (migration 0007)
  "views",
  "push_subscriptions",
  "push_marks",
  // Phase 7 (migration 0008)
  "sandboxes",
  // Attachments (migration 0011)
  "bot_files",
  // Phase 11 (migration 0013)
  "users",
  "user_logins",
  "invites",
  // Phase 11 step 2 (migration 0014)
  "user_home_hosts",
  // Phase 11 step 3 (migration 0015)
  "user_limits",
  "sandbox_use",
  // Phase 11 step 5 (migration 0017)
  "registry_bots",
  "registry_versions",
] as const;

/** Views, which only brokk_home_proxy may read (Phase 7). */
const VIEWS = ["home_proxy_access"] as const;

const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const OTHER_ACCOUNT = "11111111-1111-4111-8111-111111111111";

function event(externalId: string, account = ACCOUNT): NewEvent {
  return {
    integration: "line",
    account,
    externalId,
    chatId: "chat-1",
    chatKind: "group",
    chatName: null,
    senderId: "sender-1",
    senderName: null,
    kind: "text",
    body: "hello",
    sentAt: new Date("2026-11-17T01:00:00Z"),
  };
}

if (!adminUrl) {
  process.stderr.write(
    "@brokk/db: BROKK_TEST_DATABASE_URL is not set; the PostgreSQL tests are skipped.\n",
  );
}

describe.skipIf(!adminUrl)("database on PostgreSQL 17", () => {
  let testDb: TestDatabase;
  let owner: DbClient;
  const passwords = { eventSource: hex(), homeProxy: hex() };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    owner = createDb(testDb.ownerUrl, { applicationName: "brokk-test-owner" });
  });

  afterAll(async () => {
    await owner?.close();
    await testDb?.drop();
  });

  it("runs on PostgreSQL 17", async () => {
    const [row] = await owner.sql<
      { v: string }[]
    >`select current_setting('server_version_num') as v`;
    expect(Number(row?.v)).toBeGreaterThanOrEqual(170000);
    expect(Number(row?.v)).toBeLessThan(180000);
  });

  it("applies the migrations to an empty database, twice without error", async () => {
    await runMigrations(testDb.ownerUrl);
    await runMigrations(testDb.ownerUrl);
    const rows = await owner.sql<{ table_name: string }[]>`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`;
    expect(rows.map((r) => r.table_name).sort()).toEqual([...TABLES].sort());
    const views = await owner.sql<{ table_name: string }[]>`
      select table_name from information_schema.views
      where table_schema = 'public' order by table_name`;
    expect(views.map((r) => r.table_name)).toEqual([...VIEWS]);
    expect(await ping(owner)).toBe(true);
  });

  it("adds the Phase 2 columns, the edit_of index and the line integration row (migration 0003)", async () => {
    const cols = await owner.sql<
      {
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }[]
    >`
      select column_name, data_type, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'public' and table_name = 'events'
        and column_name in ('from_owner', 'mentions_owner', 'edit_of')
      order by column_name`;
    expect(cols).toEqual([
      {
        column_name: "edit_of",
        data_type: "text",
        is_nullable: "YES",
        column_default: null,
      },
      {
        column_name: "from_owner",
        data_type: "boolean",
        is_nullable: "NO",
        column_default: "false",
      },
      {
        column_name: "mentions_owner",
        data_type: "boolean",
        is_nullable: "NO",
        column_default: "false",
      },
    ]);
    const [index] = await owner.sql<{ indexdef: string }[]>`
      select indexdef from pg_indexes where indexname = 'events_integration_account_edit_of_idx'`;
    expect(index?.indexdef).toMatch(
      /\(integration, account, edit_of\) WHERE \(edit_of IS NOT NULL\)/,
    );
    const line = await owner.sql<{ name: string; capabilities: string[] }[]>`
      select name, capabilities from integrations where name = 'line'`;
    expect(line).toEqual([{ name: "line", capabilities: ["events", "read"] }]);
  });

  it("adds the Phase 3 tables, the bots columns and their constraints (migration 0004)", async () => {
    const cols = await owner.sql<
      { column_name: string; is_nullable: string }[]
    >`
      select column_name, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'bots'
        and column_name like 'offered_%' order by column_name`;
    expect(cols).toEqual([
      { column_name: "offered_instructions", is_nullable: "YES" },
      { column_name: "offered_instructions_version", is_nullable: "YES" },
    ]);
    const [{ type } = { type: "" }] = await owner.sql<{ type: string }[]>`
      select data_type as type from information_schema.columns
      where table_name = 'runs' and column_name = 'token_hash'`;
    expect(type).toBe("bytea");

    await owner.sql
      .begin(async (tx) => {
        const bot = one(
          await tx<{ id: string }[]>`
        insert into bots (name, instructions, user_id) values ('phase3-db-test', 'x', '00000000-0000-4000-8000-000000000001') returning id`,
        );
        const timer = one(
          await tx<{ id: string }[]>`
        insert into timers (bot_id, label, schedule, instruction)
        values (${bot.id}, 't', '{"times":["06:00"],"days":null}', 'i') returning id`,
        );
        // A batch belongs to exactly one of a timer and a trigger.
        await expect(
          tx.savepoint(
            (sp) => sp`
          insert into batches (integration, status, opened_at)
          values ('line', 'queued', now())`,
          ),
        ).rejects.toThrow(/batches_one_owner_check/);
        const batch = one(
          await tx<{ id: string }[]>`
        insert into batches (timer_id, integration, status, opened_at)
        values (${timer.id}, 'line', 'started', now()) returning id`,
        );
        const run = one(
          await tx<{ id: string }[]>`
        insert into runs (bot_id, origin, timer_id, batch_id, status, priority, token_hash)
        values (${bot.id}, 'timer', ${timer.id}, ${batch.id}, 'running', 2, '\\x01'::bytea)
        returning id`,
        );
        await expect(
          tx.savepoint(
            (sp) => sp`
          insert into runs (bot_id, origin, status, priority, token_hash)
          values (${bot.id}, 'timer', 'queued', 2, '\\x01'::bytea)`,
          ),
        ).rejects.toThrow(/runs_token_hash_key/);
        const conv = one(
          await tx<{ id: string }[]>`
        insert into conversations (bot_id) values (${bot.id}) returning id`,
        );
        await tx`insert into conversation_turns (conversation_id, seq, role, text)
               values (${conv.id}, 1, 'owner', 'hello')`;
        await expect(
          tx.savepoint(
            (sp) => sp`
          insert into conversation_turns (conversation_id, seq, role, text)
          values (${conv.id}, 1, 'bot', 'again')`,
          ),
        ).rejects.toThrow(/conversation_turns_conversation_id_seq_key/);

        // Deleting the timer keeps the run, with timer_id and batch_id cleared.
        await tx`delete from timers where id = ${timer.id}`;
        const [after] = await tx<
          { timer_id: string | null; batch_id: string | null }[]
        >`select timer_id, batch_id from runs where id = ${run.id}`;
        expect(after).toEqual({ timer_id: null, batch_id: null });

        // Deleting the bot removes its runs and conversations.
        await tx`delete from bots where id = ${bot.id}`;
        const [left] = await tx<{ runs: number; convs: number }[]>`
        select (select count(*)::int from runs where id = ${run.id}) as runs,
               (select count(*)::int from conversations where id = ${conv.id}) as convs`;
        expect(left).toEqual({ runs: 0, convs: 0 });
        // Leave nothing behind: roll the whole transaction back.
        throw new RollbackSignal();
      })
      .catch((e: unknown) => {
        if (!(e instanceof RollbackSignal)) throw e;
      });
  });

  it("adds sandboxes, the runs columns and the internal proxy view (migration 0008)", async () => {
    const cols = await owner.sql<
      { column_name: string; data_type: string; is_nullable: string }[]
    >`
      select column_name, data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'runs'
        and column_name in ('waiting_since', 'sandbox_waits', 'trace_parent')
      order by column_name`;
    expect(cols).toEqual([
      { column_name: "sandbox_waits", data_type: "integer", is_nullable: "NO" },
      { column_name: "trace_parent", data_type: "text", is_nullable: "YES" },
      {
        column_name: "waiting_since",
        data_type: "timestamp with time zone",
        is_nullable: "YES",
      },
    ]);
    await owner.sql
      .begin(async (tx) => {
        const bot = one(
          await tx<{ id: string }[]>`
        insert into bots (name, instructions, home_access, user_id)
        values ('phase7-db-test', 'x', '{a.example.test}', '00000000-0000-4000-8000-000000000001') returning id`,
        );
        const other = one(
          await tx<{ id: string }[]>`
        insert into bots (name, instructions, user_id) values ('phase7-db-other', 'x', '00000000-0000-4000-8000-000000000001') returning id`,
        );
        await tx`insert into sandboxes (bot_id, claim_name, claim_state, status, token_hash)
          values (${bot.id}, ${"bot-" + bot.id}, 'present', 'ready', '\\x02'::bytea)`;
        await tx`insert into sandboxes (bot_id, claim_name, claim_state, status, token_hash)
          values (${other.id}, ${"bot-" + other.id}, 'present', 'stopped', '\\x03'::bytea)`;
        // One sandbox per bot.
        await expect(
          tx.savepoint(
            (
              sp,
            ) => sp`insert into sandboxes (bot_id, claim_name, claim_state, status)
              values (${bot.id}, 'bot-x', 'none', 'stopped')`,
          ),
        ).rejects.toThrow(/sandboxes_bot_id_key/);
        // The view lists only starting or ready sandboxes with a token.
        const rows = await tx<
          { bot_id: string; home_access: string[] }[]
        >`select bot_id, home_access from home_proxy_access where bot_id in (${bot.id}, ${other.id})`;
        expect(rows).toEqual([
          { bot_id: bot.id, home_access: ["a.example.test"] },
        ]);
        // Deleting the bot keeps the row (its claim may still exist) with bot_id null.
        await tx`delete from bots where id = ${bot.id}`;
        const [left] = await tx<{ bot_id: string | null }[]>`
          select bot_id from sandboxes where claim_name = ${"bot-" + bot.id}`;
        expect(left).toEqual({ bot_id: null });
        throw new RollbackSignal();
      })
      .catch((e: unknown) => {
        if (!(e instanceof RollbackSignal)) throw e;
      });
  });

  it("keeps a changed line integration row when the migrations run again", async () => {
    await owner.sql`update integrations set set_up_at = now() where name = 'line'`;
    await runMigrations(testDb.ownerUrl);
    const [row] = await owner.sql<{ set: boolean }[]>`
      select set_up_at is not null as set from integrations where name = 'line'`;
    expect(row?.set).toBe(true);
  });

  it("makes trigrams from Thai: a trigram index search finds a Thai phrase inside a longer sentence", async () => {
    // Phase 0 check C7: under LC_CTYPE C, pg_trgm makes no trigrams from Thai
    // and similarity search finds nothing. brokk's databases are created
    // with character type C.UTF-8. This fails on a server created otherwise.
    const [info] = await owner.sql<{ ctype: string; ext: string | null }[]>`
      select datctype as ctype,
             (select extname from pg_extension where extname = 'pg_trgm') as ext
      from pg_database where datname = current_database()`;
    expect(info?.ext, "pg_trgm is created by the migrations").toBe("pg_trgm");

    const notes = [
      [1, "พรุ่งนี้แม่จะไปตลาดนัดตอนเช้าเพื่อซื้อผักและผลไม้", "ไปตลาดนัดตอนเช้า"],
      [2, "อย่าลืมจ่ายค่าไฟฟ้าก่อนวันที่ยี่สิบห้านะ", "จ่ายค่าไฟฟ้าก่อน"],
      [3, "คืนนี้ฝนตกหนักมากระวังน้ำท่วมถนนหน้าบ้าน", "ระวังน้ำท่วมถนน"],
    ] as const;

    await owner.sql.begin(async (tx) => {
      const [trgm] = await tx<{ n: number }[]>`
        select cardinality(show_trgm('ตลาดนัด'))::int as n`;
      expect(
        trgm?.n,
        `no trigrams from Thai: the database's character type is ${info?.ctype}; create it with C.UTF-8`,
      ).toBeGreaterThan(0);

      await tx.unsafe(
        "create temporary table thai_notes (id int primary key, body text not null) on commit drop",
      );
      for (const [id, body] of notes) {
        await tx`insert into thai_notes (id, body) values (${id}, ${body})`;
      }
      await tx.unsafe(
        "create index thai_notes_body_trgm on thai_notes using gin (body gin_trgm_ops)",
      );
      await tx.unsafe("analyze thai_notes");
      await tx.unsafe("set local enable_seqscan = off");

      for (const [id, , phrase] of notes) {
        // EXPLAIN takes no bind parameters; the phrases are constants above.
        const plan = await tx.unsafe<{ "QUERY PLAN": string }[]>(
          `explain select id from thai_notes where '${phrase}' <% body`,
        );
        expect(plan.map((r) => r["QUERY PLAN"]).join("\n")).toContain(
          "thai_notes_body_trgm",
        );
        const found = await tx<{ id: number; score: number }[]>`
          select id, word_similarity(${phrase}, body)::float8 as score
          from thai_notes where ${phrase} <% body
          order by word_similarity(${phrase}, body) desc, id`;
        expect(found[0]?.id, `phrase of note ${id}`).toBe(id);
        expect(found[0]?.score).toBeGreaterThanOrEqual(0.6);
      }
    });
  });

  it("keeps a session's display name, and allows none", async () => {
    const expiresAt = new Date("2026-12-17T00:00:00Z");
    const rows = await owner.db
      .insert(sessions)
      .values([
        {
          subject: "owner-sub",
          displayName: "Owner Name",
          expiresAt,
          userId: FIRST_ADMIN_ID,
        },
        { subject: "owner-sub", expiresAt, userId: FIRST_ADMIN_ID },
      ])
      .returning();
    expect(rows.map((r) => r.displayName)).toEqual(["Owner Name", null]);
    const again = await owner.db
      .select()
      .from(sessions)
      .where(eq(sessions.id, rows[0]?.id ?? ""));
    expect(again[0]?.displayName).toBe("Owner Name");
    await owner.db.delete(sessions);
  });

  it("creates the restricted accounts, twice without error", async () => {
    await ensureRestrictedAccounts(testDb.ownerUrl, passwords);
    await ensureRestrictedAccounts(testDb.ownerUrl, passwords);
    const roles = await owner.sql<
      { rolname: string; rolsuper: boolean; rolcreaterole: boolean }[]
    >`
      select rolname, rolsuper, rolcreaterole from pg_roles
      where rolname in (${EVENT_SOURCE_ROLE}, ${HOME_PROXY_ROLE}) order by rolname`;
    expect(roles).toEqual([
      { rolname: EVENT_SOURCE_ROLE, rolsuper: false, rolcreaterole: false },
      { rolname: HOME_PROXY_ROLE, rolsuper: false, rolcreaterole: false },
    ]);
  });

  describe("brokk_event_source", () => {
    let source: DbClient;

    beforeAll(() => {
      source = createDb(
        roleUrl(testDb.ownerUrl, EVENT_SOURCE_ROLE, passwords.eventSource),
        {
          max: 1,
        },
      );
    });

    afterAll(async () => {
      await source?.close();
    });

    it("can insert an event and a heartbeat", async () => {
      await insertEvent(source.db, event("ext-1"));
      await insertHeartbeat(source.db, "line", ACCOUNT);
      await insertEvents(source.db, [event("ext-2"), event("ext-3")]);
      const [counts] = await owner.sql<
        { events: number; heartbeats: number }[]
      >`
        select (select count(*)::int from events) as events,
               (select count(*)::int from heartbeats) as heartbeats`;
      expect(counts).toEqual({ events: 3, heartbeats: 1 });
    });

    it("inserting a duplicate (integration, external_id) succeeds and leaves one row", async () => {
      await expect(
        insertEvent(source.db, event("ext-1")),
      ).resolves.toBeUndefined();
      await expect(
        insertEvents(source.db, [event("ext-1"), event("ext-4")]),
      ).resolves.toBeUndefined();
      const rows = await owner.sql<{ n: number }[]>`
        select count(*)::int as n from events
        where integration = 'line' and external_id = 'ext-1'`;
      expect(rows[0]?.n).toBe(1);
    });

    it("keeps the same message id apart for two accounts (Phase 11)", async () => {
      await insertEvent(source.db, event("ext-shared", ACCOUNT));
      await insertEvent(source.db, event("ext-shared", OTHER_ACCOUNT));
      await insertEvent(source.db, event("ext-shared", OTHER_ACCOUNT));
      await insertHeartbeat(source.db, "line", OTHER_ACCOUNT);
      const rows = await owner.sql<{ account: string }[]>`
        select account from events where external_id = 'ext-shared'
        order by account`;
      expect(rows.map((r) => r.account)).toEqual([ACCOUNT, OTHER_ACCOUNT]);
      const beats = await owner.sql<{ n: number }[]>`
        select count(*)::int as n from heartbeats where account = ${OTHER_ACCOUNT}`;
      expect(beats[0]?.n).toBe(1);
    });

    it("can insert rows with the Phase 2 columns (migration 0003), and they default to false and null", async () => {
      await insertEvent(source.db, {
        ...event("ext-p2-edit"),
        kind: "text",
        body: "edited text",
        fromOwner: true,
        mentionsOwner: true,
        editOf: "ext-1",
      });
      await insertEvents(source.db, [
        {
          ...event("ext-p2-unsend"),
          kind: "unsend",
          body: null,
          editOf: "ext-1",
        },
        { ...event("ext-p2-unreadable"), kind: "unreadable", body: null },
      ]);
      const rows = await owner.sql<
        {
          external_id: string;
          kind: string;
          from_owner: boolean;
          mentions_owner: boolean;
          edit_of: string | null;
        }[]
      >`
        select external_id, kind, from_owner, mentions_owner, edit_of from events
        where external_id in ('ext-1', 'ext-p2-edit', 'ext-p2-unsend', 'ext-p2-unreadable')
        order by external_id`;
      expect(rows).toEqual([
        {
          external_id: "ext-1",
          kind: "text",
          from_owner: false,
          mentions_owner: false,
          edit_of: null,
        },
        {
          external_id: "ext-p2-edit",
          kind: "text",
          from_owner: true,
          mentions_owner: true,
          edit_of: "ext-1",
        },
        {
          external_id: "ext-p2-unreadable",
          kind: "unreadable",
          from_owner: false,
          mentions_owner: false,
          edit_of: null,
        },
        {
          external_id: "ext-p2-unsend",
          kind: "unsend",
          from_owner: false,
          mentions_owner: false,
          edit_of: "ext-1",
        },
      ]);
      await expectRefused(() =>
        source.sql.unsafe(`select from_owner, edit_of from events`),
      );
      await expectRefused(() =>
        source.sql.unsafe(`update events set edit_of = null`),
      );
    });

    it("is refused on select, update and delete", async () => {
      for (const table of ["events", "heartbeats"]) {
        await expectRefused(() => source.sql.unsafe(`select * from ${table}`));
        await expectRefused(() =>
          source.sql.unsafe(`select count(*) from ${table}`),
        );
        await expectRefused(() =>
          source.sql.unsafe(`update ${table} set integration = 'x'`),
        );
        await expectRefused(() => source.sql.unsafe(`delete from ${table}`));
      }
      await expectRefused(() =>
        source.sql.unsafe(
          `insert into events (integration, external_id, chat_id, chat_kind, sender_id, kind, sent_at)
           values ('line', 'ext-r', 'c', 'group', 's', 'text', now()) returning seq`,
        ),
      );
    });

    it("keeps exactly its Phase 1 rights", async () => {
      const grants = await owner.sql<
        { table_name: string; privilege_type: string }[]
      >`
        select table_name, privilege_type from information_schema.role_table_grants
        where grantee = ${EVENT_SOURCE_ROLE} order by table_name, privilege_type`;
      expect(grants).toEqual([
        { table_name: "events", privilege_type: "INSERT" },
        { table_name: "heartbeats", privilege_type: "INSERT" },
      ]);
    });

    it("is refused on every other table", async () => {
      for (const table of [
        ...TABLES.filter((t) => t !== "events" && t !== "heartbeats"),
        ...VIEWS,
      ]) {
        await expectRefused(() => source.sql.unsafe(`select * from ${table}`));
        const del = () => source.sql.unsafe(`delete from ${table}`);
        if ((VIEWS as readonly string[]).includes(table))
          await expectViewWriteRefused(del);
        else await expectRefused(del);
      }
      await expectRefused(() =>
        source.sql.unsafe(
          `insert into sessions (subject, expires_at) values ('owner', now())`,
        ),
      );
      await expectRefused(() =>
        source.sql.unsafe(`select * from drizzle.__drizzle_migrations`),
      );
    });
  });

  describe("brokk_home_proxy", () => {
    let proxy: postgres.Sql;

    beforeAll(() => {
      proxy = postgres(
        roleUrl(testDb.ownerUrl, HOME_PROXY_ROLE, passwords.homeProxy),
        {
          max: 1,
          onnotice: () => {},
        },
      );
    });

    afterAll(async () => {
      await proxy?.end({ timeout: 5 });
    });

    it("can connect", async () => {
      const [row] = await proxy<{ who: string }[]>`select current_user as who`;
      expect(row?.who).toBe(HOME_PROXY_ROLE);
    });

    it("can select from home_proxy_access and nothing else on it", async () => {
      const rows =
        await proxy`select token_hash, bot_id, home_access from home_proxy_access`;
      expect(Array.isArray(rows)).toBe(true);
      await expectViewWriteRefused(() =>
        proxy.unsafe(`delete from home_proxy_access`),
      );
      await expectViewWriteRefused(() =>
        proxy.unsafe(`update home_proxy_access set home_access = '{}'`),
      );
      const grants = await owner.sql<
        { table_name: string; privilege_type: string }[]
      >`
        select table_name, privilege_type from information_schema.role_table_grants
        where grantee = ${HOME_PROXY_ROLE} order by table_name, privilege_type`;
      expect(grants).toEqual([
        { table_name: "home_proxy_access", privilege_type: "SELECT" },
      ]);
    });

    it("is refused on every table", async () => {
      for (const table of TABLES) {
        await expectRefused(() => proxy.unsafe(`select * from ${table}`));
        await expectRefused(() => proxy.unsafe(`delete from ${table}`));
        await expectRefused(() =>
          proxy.unsafe(`update ${table} set ${firstColumn(table)} = null`),
        );
      }
      await expectRefused(() =>
        proxy.unsafe(`insert into heartbeats (integration) values ('line')`),
      );
      await expectRefused(() =>
        proxy.unsafe(
          `insert into events (integration, external_id, chat_id, chat_kind, sender_id, kind, sent_at)
           values ('line', 'ext-p', 'c', 'group', 's', 'text', now())`,
        ),
      );
      await expectRefused(() =>
        proxy.unsafe(`select * from drizzle.__drizzle_migrations`),
      );
    });
  });

  it("running the account step again with new passwords changes them", async () => {
    const next = { eventSource: hex(), homeProxy: hex() };
    await ensureRestrictedAccounts(testDb.ownerUrl, next);
    const source = postgres(
      roleUrl(testDb.ownerUrl, EVENT_SOURCE_ROLE, next.eventSource),
      {
        max: 1,
      },
    );
    try {
      const [row] = await source<{ who: string }[]>`select current_user as who`;
      expect(row?.who).toBe(EVENT_SOURCE_ROLE);
    } finally {
      await source.end({ timeout: 5 });
    }
  });
});

function firstColumn(table: (typeof TABLES)[number]): string {
  return {
    events: "chat_name",
    heartbeats: "integration",
    bots: "instructions_default_version",
    integrations: "set_up_at",
    bot_integration_grants: "capabilities",
    sessions: "subject",
    platform_state: "value",
    timers: "label",
    timer_marks: "seq",
    triggers: "label",
    watches: "label",
    watch_items: "content",
    batches: "status",
    batch_events: "event_seq",
    runs: "output",
    run_tool_calls: "result",
    run_reads: "read_name",
    wrong_marks: "note",
    conversations: "title",
    conversation_turns: "text",
    conversation_checkpoints: "text",
    requests: "after",
    feed_posts: "text",
    alerts: "text",
    memory_pages: "writer_name",
    calendar_items: "version",
    views: "source",
    push_subscriptions: "endpoint",
    push_marks: "key",
    sandboxes: "backend_id",
    bot_files: "name",
    users: "display_name",
    user_logins: "password_hash",
    invites: "used_at",
    user_home_hosts: "hostname",
    user_limits: "runs_per_day",
    sandbox_use: "stopped_at",
    registry_bots: "slug",
    registry_versions: "notes",
    bot_line_send_chats: "chat_id",
    line_sent_messages: "external_id",
  }[table];
}

/** Thrown to roll a test transaction back. */
class RollbackSignal extends Error {}

/** The one row of a query that must return exactly one. */
function one<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) {
    throw new Error(`expected one row, got ${rows.length}`);
  }
  return row;
}
