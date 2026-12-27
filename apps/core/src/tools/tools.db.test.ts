// The tool server against a real PostgreSQL 17, on a pool of one
// connection: parallel tool calls must not deadlock the pool.
//
// Regression: a tool that ran in a database transaction and issued pool
// queries from it deadlocked the whole process — every parallel call held a
// connection while waiting for one of them, /healthz timed out and the pod
// went not-ready. Read tools now run outside a transaction, and a tool's
// transaction uses only its own `q`.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { FIRST_ACCOUNT } from "@brokk/integration-api";
import { randomBytes } from "node:crypto";
import { createDb, insertEvent, runMigrations, type DbClient } from "@brokk/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RUNS_DEFAULTS } from "../config.js";
import {
  createToolServer,
  hashToken,
  newToken,
  TOKEN_HEADER,
} from "../harness/tool-server.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { LineQueries } from "../integrations/line-queries.js";
import { noRunInstruments } from "../observe/instruments.js";
import type { RunsContext } from "../runs/context.js";
import { RunEventBus } from "../runs/events.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const SESSION = "ses_pool_test";
const SINCE = "2026-12-01T00:00:00.000Z";

async function json(res: Response): Promise<{
  result?: { isError?: boolean; content?: { type: string; text?: string }[] };
}> {
  return JSON.parse(await res.text());
}

describe.skipIf(!adminUrl)("tool server and the pool on PostgreSQL 17", () => {
  const suffix = randomBytes(4).toString("hex");
  const database = `brokk_coretest_tools_${suffix}`;
  let admin: DbClient;
  let pool: DbClient;
  let botId: string;
  let runId: string;
  let token: string;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    // One connection: a tool transaction that waits on the pool deadlocks
    // on its own.
    pool = createDb(u.toString(), {
      max: 1,
      applicationName: "brokk-core-test",
    });
    const bots = await pool.sql<{ id: string }[]>`
      insert into bots (name, instructions, user_id)
      values ('reader', 'x', '00000000-0000-4000-8000-000000000001') returning id`;
    botId = bots[0]?.id ?? "";
    await pool.sql`
      insert into bot_integration_grants (bot_id, integration, capabilities)
      values (${botId}, 'line', '{events,read}')`;
    token = newToken();
    const runs = await pool.sql<{ id: string }[]>`
      insert into runs (bot_id, origin, status, priority, queued_at, started_at,
        deadline_at, token_hash, session_id)
      values (${botId}, 'owner', 'running', 0, now(), now(),
        now() + interval '10 minutes', ${hashToken(token)}, ${SESSION})
      returning id`;
    runId = runs[0]?.id ?? "";
    await insertEvent(pool.db, {
      integration: "line",
      account: FIRST_ACCOUNT,
      externalId: "m1",
      chatId: "chat-a",
      chatKind: "group",
      chatName: "Family",
      senderId: "s1",
      senderName: "A",
      kind: "text",
      body: "hello",
      sentAt: new Date(SINCE),
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  function server() {
    const ctx: RunsContext = {
      sql: pool.sql,
      config: {
        ...RUNS_DEFAULTS,
        harnessUrl: "",
        harnessPassword: "",
        workspaceUrl: "",
        workspaceToken: "",
        toolServerUrl: "",
        timeZone: "Asia/Bangkok",
      },
      heartbeats: dbHeartbeatReader(pool.sql),
      grants: dbGrantReader(pool.sql),
      line: new LineQueries({
        sql: pool.sql,
        grants: dbGrantReader(pool.sql),
      }),
      integrations: () => ["line"],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
    };
    return createToolServer(ctx);
  }

  function rpc(token: string, params: Record<string, unknown>) {
    return new Request("http://tools.example.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        [TOKEN_HEADER]: token,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params,
      }),
    });
  }

  it("a read tool completes on a one-connection pool", async () => {
    const s = server();
    const res = await s.handle(
      rpc(token, {
        name: "read_line_chats_active",
        arguments: { since: SINCE },
        _meta: { "ai.opencode/sessionID": SESSION },
      }),
    );
    const body = await json(res);
    expect(body.result?.isError).toBe(false);
  }, 30_000);

  it("parallel read tools do not deadlock the pool", async () => {
    const s = server();
    const call = () =>
      rpc(token, {
        name: "read_line_messages_in_window",
        arguments: { from: SINCE, to: "2026-12-01T00:01:00.000Z", limit: 10 },
        _meta: { "ai.opencode/sessionID": SESSION },
      });
    const [a, b] = await Promise.all([s.handle(call()), s.handle(call())]);
    const [ja, jb] = await Promise.all([json(a), json(b)]);
    expect(ja.result?.isError).toBe(false);
    expect(jb.result?.isError).toBe(false);
    const rows = await pool.sql<{ n: number }[]>`
      select count(*)::int as n from run_reads where run_id = ${runId}`;
    expect(rows[0]?.n).toBe(2);
  }, 30_000);

  it("a tool in a transaction completes on a one-connection pool", async () => {
    // feed_post runs in a transaction; its stamp reads must use the
    // transaction's own `q`, or the single connection deadlocks.
    const s = server();
    const res = await s.handle(
      rpc(token, {
        name: "feed_post",
        arguments: { text: "a post" },
        _meta: { "ai.opencode/sessionID": SESSION },
      }),
    );
    const body = await json(res);
    expect(body.result?.isError).toBe(false);
  }, 30_000);
});
