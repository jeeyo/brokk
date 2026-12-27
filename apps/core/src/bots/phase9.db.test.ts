// Phase 9: one conversation per bot, set up by asking it. A bot's own setup
// changes through cards (instructions_change, bot_rename,
// integration_access); a timer or trigger run's post shows in the bot's
// conversation; the owner can start fresh and mark turns seen.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { FIRST_ADMIN_ID } from "../users/store.js";
import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { noRunInstruments } from "../observe/instruments.js";
import type { RunsContext } from "../runs/context.js";
import { ownerHistory } from "../runs/conversation.js";
import {
  createServices,
  FRESH_LINE,
  NEW_BOT_LINE,
} from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import { buildPrompt, setupPart } from "../runs/prompt.js";
import { ownerNameFrom } from "../config.js";
import { writePrivatePage } from "../memory/pages.js";
import { insertRun } from "../runs/queue.js";
import type { Services } from "../services.js";
import { feedPost } from "../tools/output-tools.js";
import {
  botRename,
  instructionsChange,
  integrationAccess,
  triggerCreate,
} from "../tools/request-tools.js";
import { ToolError, type ToolDef, type ToolRun } from "../tools/types.js";
import { insertBot } from "./store.js";
import { setLineTriggers } from "../schedules/store.js";

// These tests make LINE triggers (off by default).
setLineTriggers(true);

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";

function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error("missing value");
  return v;
}

describe.skipIf(!adminUrl)("Phase 9 one conversation per bot", () => {
  const database = `brokk_coretest_phase9_${randomBytes(4).toString("hex")}`;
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
      timeZone: "Asia/Bangkok",
    };
    ctx = {
      sql: core.sql,
      config,
      heartbeats: dbHeartbeatReader(core.sql),
      grants: dbGrantReader(core.sql),
      line: undefined,
      integrations: () => ["line", "caldav"],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
    };
    services = createServices(ctx);
  });

  /** A bot, its conversation, and an owner turn with its queued run. */
  async function ownerRun(name = "helper", instructions = "Be brief.") {
    const botId = await insertBot(core.sql, { name, instructions });
    const conv = await services.conversations.create(botId);
    const { runId } = await services.conversations.addTurn(conv.id, {
      text: "please change yourself",
    });
    const run: ToolRun = {
      runId,
      botId,
      mode: "owner",
      sessionId: null,
      conversationId: conv.id,
      handoffRequestId: null,
    };
    return { botId, conv, run };
  }

  async function call(
    tool: ToolDef,
    args: Record<string, unknown>,
    run: ToolRun,
  ) {
    return core.sql.begin((q) => tool.run(args, { run, ctx, q }));
  }

  async function refused(p: Promise<unknown>): Promise<string> {
    try {
      await p;
    } catch (err) {
      if (err instanceof ToolError) return err.text;
      throw err;
    }
    throw new Error("not refused");
  }

  const requestId = (out: { items: unknown[] }) =>
    (out.items[0] as { requestId: string }).requestId;

  it("gives a bot one conversation, made with it; one made without instructions starts by asking for them", async () => {
    const asked = await services.bots.create({ name: "fresh" }, FIRST_ADMIN_ID);
    const again = await services.conversations.create(asked.id);
    expect(again.id).toBe(asked.conversationId);
    const view = await services.conversations.get(asked.conversationId, {});
    expect(view.turns.map((t) => [t.role, t.text])).toEqual([
      ["mark", NEW_BOT_LINE],
    ]);
    expect(view.conversation.botName).toBe("fresh");

    const told = await services.bots.create(
      {
        name: "told",
        instructions: "Summarise LINE at 08:00.",
      },
      FIRST_ADMIN_ID,
    );
    expect(
      (await services.conversations.get(told.conversationId, {})).turns,
    ).toEqual([]);
    expect(
      (await services.conversations.list(told.id, {})).map((c) => c.id),
    ).toEqual([told.conversationId]);
  });

  it("changes the instructions through a card; a card made stale fails changed_since", async () => {
    const { botId, run } = await ownerRun();
    expect(
      await refused(
        call(instructionsChange, { instructions: "Be brief." }, run),
      ),
    ).toBe("no_change");
    const first = requestId(
      await call(
        instructionsChange,
        { instructions: "Be brief. Skip groups." },
        run,
      ),
    );
    const second = requestId(
      await call(instructionsChange, { instructions: "Be long." }, run),
    );
    const card = await services.requests.get(first);
    expect(card.heading).toBe("Change instructions");
    expect(card.rows).toEqual([
      {
        label: "Instructions",
        old: "Be brief.",
        new: "Be brief. Skip groups.",
      },
    ]);
    // Nothing changes until the card is confirmed.
    expect((await services.bots.get(botId)).instructions).toBe("Be brief.");

    expect((await services.requests.confirm(first)).state).toBe("done");
    expect((await services.bots.get(botId)).instructions).toBe(
      "Be brief. Skip groups.",
    );
    const stale = await services.requests.confirm(second);
    expect([stale.state, stale.failure]).toEqual(["failed", "changed_since"]);
    expect((await services.bots.get(botId)).instructions).toBe(
      "Be brief. Skip groups.",
    );
  });

  it("renames through a card, refusing a name another bot has", async () => {
    const { botId, run } = await ownerRun();
    await insertBot(core.sql, { name: "taken", instructions: "" });
    expect(await refused(call(botRename, { name: "taken" }, run))).toBe(
      "name_taken",
    );
    expect(await refused(call(botRename, { name: '"quoted"' }, run))).toBe(
      "bad_input:name",
    );
    expect(await refused(call(botRename, { name: "two  spaces" }, run))).toBe(
      "bad_input:name",
    );
    const id = requestId(await call(botRename, { name: "morning" }, run));
    expect((await services.requests.get(id)).heading).toBe("Rename bot");
    await services.requests.confirm(id);
    expect((await services.bots.get(botId)).name).toBe("morning");
  });

  it("changes integration access through a card, only to what the integration offers", async () => {
    const { botId, run } = await ownerRun();
    expect(
      await refused(
        call(
          integrationAccess,
          { integration: "line", capabilities: ["action"] },
          run,
        ),
      ),
    ).toBe("bad_input:capabilities");
    expect(
      await refused(
        call(
          integrationAccess,
          { integration: "mail", capabilities: ["read"] },
          run,
        ),
      ),
    ).toBe("not_found");
    const id = requestId(
      await call(
        integrationAccess,
        { integration: "line", capabilities: ["read", "events"] },
        run,
      ),
    );
    const card = await services.requests.get(id);
    expect(card.heading).toBe("Change integration access");
    expect(card.rows).toEqual([
      { label: "Integration", old: "LINE", new: "LINE" },
      {
        label: "Access",
        old: "No access",
        new: "Get its new messages in timer and trigger runs; read its data when needed",
      },
    ]);
    expect((await services.bots.get(botId)).grants).toEqual([]);
    expect((await services.requests.confirm(id)).state).toBe("done");
    expect((await services.bots.get(botId)).grants).toEqual([
      { integration: "line", capabilities: ["events", "read"] },
    ]);
    expect(
      await refused(
        call(
          integrationAccess,
          { integration: "line", capabilities: ["events", "read"] },
          run,
        ),
      ),
    ).toBe("no_change");
    // Removing access is a card too.
    const off = requestId(
      await call(
        integrationAccess,
        { integration: "line", capabilities: [] },
        run,
      ),
    );
    await services.requests.confirm(off);
    expect((await services.bots.get(botId)).grants).toEqual([]);
  });

  it("shows a trigger run's feed post in the bot's conversation as unread; an owner run's post is not repeated there", async () => {
    const { botId, conv, run } = await ownerRun("digest");
    await services.conversations.markRead(conv.id);
    await call(feedPost, { text: "Owner-run post" }, run);
    const triggerRunId = await insertRun(core.sql, {
      botId,
      origin: "trigger",
    });
    await call(
      feedPost,
      { text: "# Morning\nThree chats were busy." },
      {
        runId: triggerRunId,
        botId,
        mode: "trigger",
        sessionId: null,
        conversationId: null,
        handoffRequestId: null,
      },
    );
    const view = await services.conversations.get(conv.id, {});
    const posts = view.turns.filter((t) => t.post !== null);
    expect(posts).toHaveLength(1);
    const post = must(posts[0]);
    expect(post.role).toBe("bot");
    expect(post.text).toBe("# Morning\nThree chats were busy.");
    expect(post.post).toMatchObject({ kind: "feed", origin: "trigger" });

    const summary = must(
      (await services.bots.list(FIRST_ADMIN_ID)).find((b) => b.id === botId),
    );
    expect(summary.conversationId).toBe(conv.id);
    expect(summary.unread).toBe(1);
    expect(summary.lastTurn).toMatchObject({ role: "bot", line: "Morning" });

    const feed = await services.outputs.feed({ botId });
    expect(feed.find((f) => f.text.startsWith("# Morning"))?.turnSeq).toBe(
      post.seq,
    );
    expect(feed.find((f) => f.text === "Owner-run post")?.turnSeq).toBeNull();

    await services.conversations.markRead(conv.id);
    expect(
      must(
        (await services.bots.list(FIRST_ADMIN_ID)).find((b) => b.id === botId),
      ).unread,
    ).toBe(0);

    // Deleting the post removes its turn.
    await services.outputs.removeFeedPost(must(post.post).id);
    expect(
      (await services.conversations.get(conv.id, {})).turns.some(
        (t) => t.id === post.id,
      ),
    ).toBe(false);
  });

  it("starts fresh: the bot is given no earlier turn, which stays on screen", async () => {
    const { conv, run } = await ownerRun();
    await expect(
      services.conversations.startFresh(conv.id),
    ).rejects.toMatchObject({
      code: "busy",
    });
    await core.sql`update runs set status = 'succeeded', ended_at = now() where id = ${run.runId}`;
    await services.conversations.startFresh(conv.id);
    const view = await services.conversations.get(conv.id, {});
    const mark = must(view.turns.at(-1));
    expect([mark.role, mark.text]).toEqual(["mark", FRESH_LINE]);
    expect(view.conversation.freshFromSeq).toBe(mark.seq);
    expect(view.turns).toHaveLength(2);

    const { turnId } = await services.conversations.addTurn(conv.id, {
      text: "hello again",
    });
    const history = await ownerHistory(core.sql, conv.id, turnId);
    expect(history.checkpoint?.text).toBe("");
    expect(history.earlier).toEqual([]);
    expect(history.all).toHaveLength(3);
  });

  it("takes names in any script with single spaces", async () => {
    const thai = await services.bots.create(
      { name: "  แบดมินตัน buddy " },
      FIRST_ADMIN_ID,
    );
    expect(thai.name).toBe("แบดมินตัน buddy");
    await expect(
      services.bots.create({ name: "-dash first" }, FIRST_ADMIN_ID),
    ).rejects.toMatchObject({ code: "bad_input" });
    await expect(
      services.bots.create({ name: "x".repeat(41) }, FIRST_ADMIN_ID),
    ).rejects.toMatchObject({ code: "bad_input" });
  });

  it("proposes a trigger while its access card waits; confirmed first, it fails needs_access and retries after", async () => {
    const { botId, run } = await ownerRun();
    const trigger = {
      label: "Badminton",
      integration: "line",
      filter: { chatKind: "group" },
      instruction: "Alert me about court bookings.",
    };
    // No access and no access card: refused as before.
    expect(await refused(call(triggerCreate, trigger, run))).toBe(
      "bad_input:integration",
    );
    const access = requestId(
      await call(
        integrationAccess,
        { integration: "line", capabilities: ["events", "read"] },
        run,
      ),
    );
    const out = await call(triggerCreate, trigger, run);
    expect(out.note).toContain("confirm the access card before this one");
    const triggerCard = requestId(out);

    const early = await services.requests.confirm(triggerCard);
    expect([early.state, early.failure]).toEqual(["failed", "needs_access"]);
    expect(early.failureText).toContain("Confirm its access card first");

    await services.requests.confirm(access);
    expect((await services.requests.retry(triggerCard)).state).toBe("done");
    expect((await services.bots.get(botId)).triggers).toHaveLength(1);
  });

  it("waits for an access card asked for in the same step", async () => {
    const { run } = await ownerRun();
    // The model calls both tools at once: the trigger's check starts first,
    // and the access card commits a moment later.
    const trigger = call(
      triggerCreate,
      {
        label: "Badminton",
        integration: "line",
        filter: { chatKind: "group" },
        instruction: "Alert me about court bookings.",
      },
      run,
    );
    await new Promise((r) => setTimeout(r, 400));
    await call(
      integrationAccess,
      { integration: "line", capabilities: ["events"] },
      run,
    );
    expect((await trigger).note).toContain(
      "confirm the access card before this one",
    );
  });

  it("finds a trigger's chats by name, without read access", async () => {
    const { botId, run } = await ownerRun();
    await core.sql`
      insert into bot_integration_grants (bot_id, integration, capabilities)
      values (${botId}, 'line', '{events}')`;
    const event = (id: string, chat: string, name: string) => core.sql`
      insert into events (integration, account, external_id, chat_id, chat_kind, chat_name, sender_id,
        sender_name, from_owner, kind, body, sent_at, stored_at)
      values ('line', '00000000-0000-4000-8000-000000000001', ${id}, ${chat}, 'group', ${name}, 's1', 'Nok', false, 'text', 'hi', now(), now())`;
    await core.sql`
      insert into events (integration, account, external_id, chat_id, chat_kind, chat_name, sender_id,
        sender_name, from_owner, kind, body, sent_at, stored_at)
      values ('line', '00000000-0000-4000-8000-000000000001', 'e0', 'chat-old', 'group', 'Badminton', 's1', 'Nok', false, 'text', 'old',
        now() - interval '90 days', now() - interval '90 days')`;
    await event("e1", "chat-bad", "Badminton");
    await event("e2", "chat-fam", "Family");
    const trigger = (filter: object) => ({
      label: "Courts",
      integration: "line",
      filter,
      instruction: "Alert me about court bookings.",
    });
    expect(
      await refused(
        call(triggerCreate, trigger({ chatNames: ["Tennis"] }), run),
      ),
    ).toBe("unknown_chat");
    const id = requestId(
      await call(
        triggerCreate,
        trigger({ chatKind: "group", chatNames: ["badminton"] }),
        run,
      ),
    );
    const card = await services.requests.get(id);
    const chats = card.rows.find((r) => r.label === "Chats");
    expect(chats?.new).toContain("Badminton");
    expect(chats?.new).not.toContain("Family");
    await services.requests.confirm(id);
    const [made] = (await services.bots.get(botId)).triggers;
    expect(made?.filter.chatIds).toEqual(["chat-bad"]);
  });

  it("counts a bot's waiting cards in the Bots list", async () => {
    const { botId, run } = await ownerRun();
    await call(instructionsChange, { instructions: "Be short." }, run);
    await call(botRename, { name: "shorty" }, run);
    const row = must(
      (await services.bots.list(FIRST_ADMIN_ID)).find((b) => b.id === botId),
    );
    expect(row.waitingCards).toBe(2);
  });

  it("leaves out memory links to pages not written yet and says so", async () => {
    const { botId, run } = await ownerRun();
    const out = await writePrivatePage(core.sql, {
      botId,
      runId: run.runId,
      origin: "owner",
      title: "Family chat",
      text: "Dinner on Monday.",
      links: ["Work chat"],
      pageMaxChars: 20_000,
      pagesPerBot: 100,
    });
    expect(out.created).toBe(true);
    expect(out.linksLeftOut).toEqual(["work chat"]);
  });

  it("tells every run the owner's name", () => {
    const at = new Date("2026-11-22T07:00:00+07:00");
    const base = {
      botName: "b",
      at,
      timeZone: "Asia/Bangkok",
      instructions: "x",
      lateMinutes: 10,
    };
    expect(
      buildPrompt({ ...base, origin: "trigger", ownerName: "jo" }),
    ).toContain('The owner, the one person you work for, is called "jo".');
    expect(buildPrompt({ ...base, origin: "owner" })).not.toContain(
      "is called",
    );
    expect(ownerNameFrom(' a "b"\nc ')).toBe("a b c");
    expect(ownerNameFrom("   ")).toBeUndefined();
  });

  it("gives an owner run its setup, with chat-named parts quoted", async () => {
    const { botId } = await ownerRun();
    await core.sql`
      insert into bot_integration_grants (bot_id, integration, capabilities)
      values (${botId}, 'line', '{read}')`;
    await services.schedules.createTimer(botId, {
      label: "Morning <summary>",
      schedule: { times: ["08:00"], days: null },
      instruction: "Summarise the night.",
    });
    const text = await setupPart(core.sql, botId, {
      timeZone: "Asia/Bangkok",
      integrations: ["line"],
    });
    expect(text).toContain(
      '{"integration":"line","offered":["events","read"],"yours":["read"]}',
    );
    expect(text).toContain('<quoted-data kind="your-timers"');
    expect(text).toContain("Morning \\u003csummary>");
    expect(text).toContain("Triggers: none.");
    expect(text).toContain("instructions_change");
    expect(text).not.toContain("caldav");
  });
});
