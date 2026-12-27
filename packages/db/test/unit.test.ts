// Checks that need no database.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  ALERT_TITLE_MAX,
  EVENT_KINDS,
  PUSH_KINDS,
  RUN_FAILURES_COUNTING,
  SANDBOX_STATUSES,
  TOOL_ERROR_CODES,
  TOOL_GRANTS,
  TURN_ROLES,
  VIEW_TITLE_MAX,
  ensureRestrictedAccounts,
  migrationsFolder,
  roleUrl,
  schema,
} from "../src/index.js";

describe("schema", () => {
  it("defines exactly the Phase 1 to 7 tables", () => {
    const names = Object.values(schema).map((t) => getTableConfig(t).name);
    expect(names.sort()).toEqual(
      [
        "bot_integration_grants",
        "bots",
        "events",
        "heartbeats",
        "integrations",
        "sessions",
        "platform_state",
        "timers",
        "timer_marks",
        "triggers",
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
        "memory_pages",
        "calendar_items",
        "views",
        "push_subscriptions",
        "push_marks",
        "sandboxes",
        "bot_files",
        "users",
        "user_logins",
        "invites",
        "user_home_hosts",
        "user_limits",
        "sandbox_use",
        "registry_bots",
        "registry_versions",
        "bot_line_send_chats",
        "line_sent_messages",
      ].sort(),
    );
  });

  it("has migration 0004 with the Phase 3 tables, the bots columns and no rows", () => {
    const sql = readFileSync(join(migrationsFolder, "0004_runs.sql"), "utf8");
    expect(sql).toContain(
      'ALTER TABLE "bots" ADD COLUMN "offered_instructions" text;',
    );
    expect(sql).toContain(
      'ALTER TABLE "bots" ADD COLUMN "offered_instructions_version" text;',
    );
    expect(sql).toContain(
      'CONSTRAINT "runs_token_hash_key" UNIQUE("token_hash")',
    );
    expect(sql).toContain('CONSTRAINT "batches_one_owner_check" CHECK');
    expect(sql).toContain(
      'CREATE INDEX "runs_status_priority_queued_at_idx" ON "runs" USING btree ("status","priority","queued_at");',
    );
    expect(sql).toContain(
      'CREATE INDEX "requests_state_expires_at_idx" ON "requests" USING btree ("state","expires_at");',
    );
    expect(sql).toMatch(
      /"batch_events_event_seq_events_seq_fk" FOREIGN KEY \("event_seq"\) REFERENCES "public"\."events"\("seq"\) ON DELETE cascade/,
    );
    expect(sql).not.toMatch(/INSERT INTO/i);
    expect(sql).not.toMatch(/GRANT/i);
  });

  it("has a generated migration creating every table and the event uniqueness", () => {
    const files = readdirSync(migrationsFolder).filter((f) =>
      f.endsWith(".sql"),
    );
    expect(files.length).toBeGreaterThan(0);
    const sql = files
      .map((f) => readFileSync(join(migrationsFolder, f), "utf8"))
      .join("\n");
    for (const table of Object.values(schema).map(
      (t) => getTableConfig(t).name,
    )) {
      expect(sql).toContain(`CREATE TABLE "${table}"`);
    }
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "[a-z_]+" ON "events" USING btree \("integration","external_id"\)/,
    );
    // Phase 11 step 4: unique per account.
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "[a-z_]+" ON "events" USING btree \("integration","account","external_id"\)/,
    );
    expect(sql).toContain(
      'ALTER TABLE "sessions" ADD COLUMN "display_name" text;',
    );
    expect(sql).toContain("CREATE EXTENSION IF NOT EXISTS pg_trgm;");
  });

  it("has migration 0003 with the Phase 2 columns, index and line row", () => {
    const sql = readFileSync(
      join(migrationsFolder, "0003_line_events.sql"),
      "utf8",
    );
    expect(sql).toContain(
      'ALTER TABLE "events" ADD COLUMN "from_owner" boolean DEFAULT false NOT NULL;',
    );
    expect(sql).toContain(
      'ALTER TABLE "events" ADD COLUMN "mentions_owner" boolean DEFAULT false NOT NULL;',
    );
    expect(sql).toContain('ALTER TABLE "events" ADD COLUMN "edit_of" text;');
    expect(sql).toContain(
      'CREATE INDEX "events_integration_edit_of_idx" ON "events" USING btree ("integration","edit_of") WHERE "events"."edit_of" is not null;',
    );
    expect(sql).toContain(
      `INSERT INTO "integrations" ("name", "capabilities") VALUES ('line', '{events,read}') ON CONFLICT ("name") DO NOTHING;`,
    );
  });

  it("has migration 0005 with memory_pages, its trigram index and no rows", () => {
    const sql = readFileSync(join(migrationsFolder, "0005_memory.sql"), "utf8");
    expect(sql).toContain('CREATE TABLE "memory_pages"');
    expect(sql).toContain(
      `"search_text" text GENERATED ALWAYS AS (title || ' ' || body) STORED NOT NULL`,
    );
    expect(sql).toContain(
      'CREATE INDEX "memory_pages_search_trgm_idx" ON "memory_pages" USING gin ("search_text" gin_trgm_ops);',
    );
    expect(sql).toContain(
      `CREATE UNIQUE INDEX "memory_pages_private_title_key" ON "memory_pages" USING btree ("bot_id",lower(title)) WHERE scope = 'private';`,
    );
    expect(sql).toContain('CONSTRAINT "memory_pages_scope_check" CHECK');
    expect(sql).not.toMatch(/INSERT INTO/i);
    expect(sql).not.toMatch(/GRANT/i);
    expect(sql).not.toContain("calendar_items");
  });

  it("has migration 0006 after 0005 with calendar_items, the requests columns and the caldav rows", () => {
    const journal = JSON.parse(
      readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string }[] };
    const tags = journal.entries.map((e) => e.tag);
    expect(
      tags.slice(tags.indexOf("0005_memory"), tags.indexOf("0005_memory") + 2),
    ).toEqual(["0005_memory", "0006_calendar"]);
    const sql = readFileSync(
      join(migrationsFolder, "0006_calendar.sql"),
      "utf8",
    );
    expect(sql).toContain('CREATE TABLE "calendar_items"');
    expect(sql).toContain('ALTER TABLE "requests" ADD COLUMN "item_id" uuid;');
    expect(sql).toContain(
      `insert into integrations (name, capabilities) values ('caldav', '{read,action}')`,
    );
    expect(sql).not.toContain("memory_pages");
    expect(sql).not.toMatch(/\bGRANT\b/i);
  });

  it("has migration 0007 after 0006 with views, push subscriptions, push marks and two columns", () => {
    const journal = JSON.parse(
      readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string }[] };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags.indexOf("0007_views_push")).toBe(
      tags.indexOf("0006_calendar") + 1,
    );
    const sql = readFileSync(
      join(migrationsFolder, "0007_views_push.sql"),
      "utf8",
    );
    expect(sql).toContain('CREATE TABLE "views"');
    expect(sql).toContain('CREATE TABLE "push_subscriptions"');
    expect(sql).toContain('CREATE TABLE "push_marks"');
    expect(sql).toContain(
      'CONSTRAINT "push_subscriptions_endpoint_key" UNIQUE("endpoint")',
    );
    expect(sql).toContain('ALTER TABLE "alerts" ADD COLUMN "title" text;');
    expect(sql).toContain(
      'ALTER TABLE "conversation_turns" ADD COLUMN "view_id" uuid;',
    );
    expect(sql).toContain(
      'FOREIGN KEY ("view_id") REFERENCES "public"."views"("id") ON DELETE set null',
    );
    expect(sql).toContain(
      'FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade',
    );
    expect(sql).not.toMatch(/INSERT INTO/i);
    expect(sql).not.toMatch(/\bGRANT\b/i);
  });

  it("knows the Phase 6 turn role and limits", () => {
    expect(TURN_ROLES).toContain("view");
    expect(ALERT_TITLE_MAX).toBe(80);
    expect(VIEW_TITLE_MAX).toBe(120);
    expect(PUSH_KINDS).toEqual([
      "alert",
      "disconnect",
      "pause",
      "test",
      "message",
    ]);
  });

  it("has migration 0008 after 0007 with sandboxes, the runs columns, the view and the digester grant", () => {
    const journal = JSON.parse(
      readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8"),
    ) as { entries: { idx: number; tag: string }[] };
    const tags = journal.entries.map((e) => e.tag);
    expect(tags.indexOf("0008_sandboxes")).toBe(
      tags.indexOf("0007_views_push") + 1,
    );
    const sql = readFileSync(
      join(migrationsFolder, "0008_sandboxes.sql"),
      "utf8",
    );
    expect(sql).toContain('CREATE TABLE "sandboxes"');
    expect(sql).toContain(
      'CONSTRAINT "sandboxes_token_hash_key" UNIQUE("token_hash")',
    );
    expect(sql).toContain(
      'ALTER TABLE "runs" ADD COLUMN "sandbox_waits" integer DEFAULT 0 NOT NULL;',
    );
    expect(sql).toContain("create or replace view home_proxy_access as");
    expect(sql).toContain("s.status in ('starting', 'ready')");
    expect(sql).toContain("array_append(tool_grants, 'browser')");
    expect(sql).not.toMatch(/GRANT/);
    expect(TOOL_GRANTS).toEqual(["browser", "shell"]);
    expect(SANDBOX_STATUSES).toEqual([
      "stopped",
      "starting",
      "ready",
      "stopping",
      "failed",
    ]);
    expect(RUN_FAILURES_COUNTING).toContain("sandbox_unavailable");
    expect(TOOL_ERROR_CODES).toContain("sandbox_not_ready");
  });

  it("knows the Phase 2 event kinds", () => {
    expect(EVENT_KINDS).toContain("unreadable");
    expect(EVENT_KINDS).toContain("unsend");
  });

  it("leaves the first migration as it was approved", () => {
    const first = readFileSync(join(migrationsFolder, "0000_init.sql"), "utf8");
    expect(first).not.toContain("display_name");
    expect(first).not.toContain("pg_trgm");
  });
});

describe("roleUrl", () => {
  it("replaces only the user and password", () => {
    const url = roleUrl(
      "postgres://owner:pw@db.example:5432/brokk?sslmode=disable",
      "brokk_event_source",
      "abc123",
    );
    expect(url).toBe(
      "postgres://brokk_event_source:abc123@db.example:5432/brokk?sslmode=disable",
    );
  });
});

describe("ensureRestrictedAccounts", () => {
  it("refuses a password that is not hex before connecting", async () => {
    await expect(
      ensureRestrictedAccounts("postgres://nobody@127.0.0.1:1/none", {
        eventSource: "x'; drop table events; --",
        homeProxy: "a".repeat(64),
      }),
    ).rejects.toThrow(/must be hex/);
  });
});
