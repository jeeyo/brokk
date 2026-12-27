// Phase 10: FreshRSS in brokk-core. Its reads from the events table (only
// with `read` on freshrss; lists give excerpts, `article` the whole text),
// its batches (at most 100 articles, newest first), the trigger's feed
// default, and its coverage stamp's words.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { FIRST_ACCOUNT } from "@brokk/integration-api";
import { randomBytes } from "node:crypto";
import {
  createDb,
  insertEvents,
  runMigrations,
  type DbClient,
} from "@brokk/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertBot } from "../bots/store.js";
import { RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { noRunInstruments } from "../observe/instruments.js";
import { stampText } from "../outputs/coverage-stamp.js";
import { buildTimerBatch } from "../runs/batch.js";
import type { RunsContext } from "../runs/context.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { insertRun } from "../runs/queue.js";
import { createMarks, insertTimer } from "../schedules/store.js";
import type { Services } from "../services.js";
import { messageItem } from "../tools/integration-read.js";
import { triggerCreate } from "../tools/request-tools.js";
import type { ToolRun } from "../tools/types.js";
import { dbHeartbeatReader } from "./connection.js";
import {
  EXCERPT_CHARS,
  FreshrssQueries,
  articleItem,
  splitArticle,
} from "./freshrss-queries.js";
import { dbGrantReader, GrantError } from "./grants.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const TZ = "Asia/Bangkok";

function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error("missing value");
  return v;
}

describe.skipIf(!adminUrl)("FreshRSS in brokk-core", () => {
  const database = `brokk_coretest_freshrss_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let ctx: RunsContext;
  let services: Services;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 4 });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats cascade`;
    const config: RunsConfig = {
      ...RUNS_DEFAULTS,
      harnessUrl: "",
      harnessPassword: "",
      workspaceUrl: "",
      workspaceToken: "",
      toolServerUrl: "",
      timeZone: TZ,
    };
    ctx = {
      sql: core.sql,
      config,
      heartbeats: dbHeartbeatReader(core.sql),
      grants: dbGrantReader(core.sql),
      line: undefined,
      integrations: () => ["freshrss"],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
    };
    services = createServices(ctx);
  });

  async function articles(n: number, text = "x".repeat(3000)) {
    const base = Date.parse("2026-11-22T00:00:00Z");
    await insertEvents(
      core.db,
      Array.from({ length: n }, (_, i) => ({
        integration: "freshrss",
        account: FIRST_ACCOUNT,
        externalId: `tag:google.com,2005:reader/item/${i}`,
        chatId: i % 2 ? "feed/1" : "feed/2",
        chatKind: "feed" as const,
        chatName: i % 2 ? "Hacker News" : "Badminton Club",
        senderId: "feed/1",
        senderName: "Ann",
        kind: "article" as const,
        body: `Article ${i}\nhttps://example.test/${i}\n\n${text}`,
        sentAt: new Date(base + i * 60_000),
      })),
    );
  }

  async function bot(caps: string[]) {
    const id = await insertBot(core.sql, {
      name: `b${randomBytes(3).toString("hex")}`,
      instructions: "x",
    });
    if (caps.length)
      await core.sql`
        insert into bot_integration_grants (bot_id, integration, capabilities)
        values (${id}, 'freshrss', ${caps}::text[])`;
    return id;
  }

  it("reads feeds and articles only with read, excerpts in lists and the whole text by id", async () => {
    await articles(4);
    const q = new FreshrssQueries(core.sql as never, ctx.grants);
    const none = await bot([]);
    await expect(
      q.feedsActive(none, { since: "2026-11-21T00:00:00Z" }),
    ).rejects.toBeInstanceOf(GrantError);

    const b = await bot(["read"]);
    const feeds = await q.feedsActive(b, { since: "2026-11-21T00:00:00Z" });
    expect(feeds.feeds.map((f) => [f.feed, f.articles]).sort()).toEqual([
      ["Badminton Club", 2],
      ["Hacker News", 2],
    ]);

    const list = await q.articlesInWindow(b, {
      from: "2026-11-21T00:00:00Z",
      to: "2026-11-23T00:00:00Z",
      feedId: "feed/1",
      limit: 1,
    });
    expect(list.articles.map((a) => a.id)).toEqual([
      "tag:google.com,2005:reader/item/3",
    ]);
    expect(list.omitted).toBe(1);
    const item = articleItem(must(list.articles[0]), TZ);
    expect(item).toMatchObject({
      feed: "Hacker News",
      title: "Article 3",
      url: "https://example.test/3",
      more: true,
    });
    expect((item["text"] as string).length).toBe(EXCERPT_CHARS);

    const full = must(
      await q.article(b, { id: "tag:google.com,2005:reader/item/3" }),
    );
    expect(articleItem(full, TZ, true)["text"]).toBe("x".repeat(3000));
    expect(splitArticle("Only a title").title).toBe("Only a title");
  });

  it("gives a timer at most 100 articles, newest first, as excerpts, and words its stamp in articles and feeds", async () => {
    const b = await bot(["events", "read"]);
    const timerId = await insertTimer(core.sql, b, {
      label: "Morning",
      schedule: { times: ["07:00"], days: null },
      instruction: "Digest my feeds.",
      enabled: true,
    });
    await createMarks(core.sql, timerId, ["freshrss"]);
    await articles(150);
    const runId = await insertRun(core.sql, {
      botId: b,
      origin: "timer",
      timerId,
    });
    const batches = await buildTimerBatch(
      core.sql,
      {
        id: runId,
        bot_id: b,
        timer_id: timerId,
        started_at: new Date().toISOString(),
      },
      { messageLimit: 300, lateMinutes: 10 },
    );
    const batch = must(batches.find((x) => x.integration === "freshrss"));
    expect(batch.messages).toHaveLength(100);
    expect(batch.leftOut).toBe(50);
    expect(batch.messages.at(-1)?.text?.startsWith("Article 149")).toBe(true);
    const shown = messageItem(must(batch.messages[0]), TZ, 10);
    expect(shown).toMatchObject({ title: "Article 50", more: true });

    expect(
      stampText(
        {
          nothing: false,
          lines: [
            {
              integration: "freshrss",
              from: "2026-11-22T00:00:00Z",
              to: "2026-11-22T01:00:00Z",
              messages: 12,
              chats: 5,
              disconnected: [],
              late: { count: 0, sentFrom: null, sentTo: null },
              leftOut: 0,
            },
          ],
        } as never,
        TZ,
        300,
        new Date("2026-11-22T02:00:00Z"),
      ),
    ).toBe("FreshRSS, 07:00 to 08:00, 12 articles in 5 feeds");
  });

  it("defaults a FreshRSS trigger to feeds, by name", async () => {
    await articles(2);
    const b = await bot(["events", "read"]);
    const conv = await services.conversations.create(b);
    const { runId } = await services.conversations.addTurn(conv.id, {
      text: "alert me about badminton",
    });
    const run: ToolRun = {
      runId,
      botId: b,
      mode: "owner",
      sessionId: null,
      conversationId: conv.id,
      handoffRequestId: null,
    };
    const out = await core.sql.begin((q) =>
      triggerCreate.run(
        {
          label: "Badminton",
          integration: "freshrss",
          filter: { chatNames: ["Badminton Club"] },
          instruction: "Alert me about court bookings.",
        },
        { run, ctx, q },
      ),
    );
    const id = (out.items[0] as { requestId: string }).requestId;
    await services.requests.confirm(id);
    const [t] = (await services.bots.get(b)).triggers;
    expect(t?.filter).toMatchObject({
      chatKind: "feed",
      chatIds: ["feed/2"],
      fromOwner: null,
    });
    expect(t?.filterText).toContain("Feeds; only Badminton Club");
  });
});
