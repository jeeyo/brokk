// Sending on LINE against a real PostgreSQL 17, with brokk-line replaced by a
// function: the chats a bot may send to, the stored proposal and its card,
// the check right before sending, the failures, and how the message reads
// once it has synced back.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { IntegrationError, type ErrorCode } from "@brokk/integration-api";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertBot } from "../bots/store.js";
import { RUNS_DEFAULTS } from "../config.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import { recordSent } from "../integrations/line-send.js";
import { noRunInstruments } from "../observe/instruments.js";
import type { RunsContext } from "../runs/context.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import type { Services } from "../services.js";
import { lineSend, lineSendChats } from "../tools/line-send.js";
import { ToolError, type ToolRun } from "../tools/types.js";
import { executeOne } from "./execute.js";
import { sourceOf } from "./validate.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const FRIENDS = `c${"a".repeat(32)}`;
const WORK = `c${"b".repeat(32)}`;

describe.skipIf(!adminUrl)("sending on LINE, on PostgreSQL 17", () => {
  const database = `brokk_coretest_linesend_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let ctx: RunsContext;
  let services: Services;
  let botId: string;
  let run: ToolRun;
  let sent: {
    account: string;
    id: string;
    chatId: string;
    text: string;
    mentions?: unknown;
  }[];
  let plainOnly: boolean;
  let fail: ErrorCode | undefined;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 6 });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  async function message(
    externalId: string,
    chatId: string,
    chatName: string,
    fromOwner = false,
  ) {
    await core.sql`
      insert into events (integration, account, external_id, chat_id, chat_kind, chat_name, sender_id,
        sender_name, from_owner, kind, body, sent_at)
      values ('line', ${ACCOUNT}, ${externalId}, ${chatId}, 'group', ${chatName}, 's1',
        'Somchai', ${fromOwner}, 'text', 'Dinner?', now())`;
  }

  beforeEach(async () => {
    await core.sql`truncate bots, events, heartbeats, line_sent_messages cascade`;
    sent = [];
    fail = undefined;
    plainOnly = false;
    ctx = {
      sql: core.sql,
      config: {
        ...RUNS_DEFAULTS,
        harnessUrl: "",
        harnessPassword: "",
        workspaceUrl: "",
        workspaceToken: "",
        toolServerUrl: "",
        timeZone: "Asia/Bangkok",
      },
      heartbeats: dbHeartbeatReader(core.sql),
      grants: dbGrantReader(core.sql),
      line: undefined,
      integrations: () => ["line"],
      instruments: noRunInstruments,
      bus: new RunEventBus(),
    };
    services = createServices(ctx);
    botId = await insertBot(core.sql, { name: "helper", instructions: "Hi." });
    await message("m1", FRIENDS, "Friends");
    await message("m2", WORK, "Work");
    const conv = await services.conversations.create(botId);
    const { runId } = await services.conversations.addTurn(conv.id, {
      text: "tell them yes",
    });
    run = {
      runId,
      botId,
      mode: "owner",
      sessionId: null,
      conversationId: conv.id,
      handoffRequestId: null,
    };
  });

  const allow = (...chatIds: string[]) =>
    services.bots.putLineChats(botId, { chatIds });
  const call = (chatId: string, text: string) =>
    lineSend.run(
      { chatId, text, basis: { ownerRequest: true } },
      { run, ctx, q: core.sql },
    );
  async function propose(text = "Yes, see you there!"): Promise<string> {
    const out = await call(FRIENDS, text);
    return (out.items[0] as { requestId: string }).requestId;
  }
  const execute = () =>
    executeOne({
      sql: core.sql,
      caldav: () => undefined,
      sendLine:
        () => async (account, id, chatId, text, allowPlain, mentions) => {
          if (fail) throw new IntegrationError(fail);
          if (plainOnly && !allowPlain)
            throw new IntegrationError("plain_only");
          sent.push({
            account,
            id,
            chatId,
            text,
            ...(mentions.length > 0 ? { mentions } : {}),
          });
          return {
            outcome: "done",
            item: { messageId: "line-99", encrypted: !plainOnly },
          };
        },
    });
  const refusal = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (err: unknown) => (err instanceof ToolError ? err.text : String(err)),
    );

  it("lets the owner pick only chats they have, one bot at a time", async () => {
    expect(
      (await services.bots.lineChats(botId)).map((c) => c.allowed),
    ).toEqual([false, false]);
    expect(await lineSend.offeredTo?.(run, ctx)).toBe(false);
    expect(await allow(FRIENDS)).toMatchObject([
      { id: FRIENDS, name: "Friends", allowed: true },
      { id: WORK, allowed: false },
    ]);
    expect(await lineSend.offeredTo?.(run, ctx)).toBe(true);
    const other = await insertBot(core.sql, { name: "b2", instructions: "." });
    expect(await lineSend.offeredTo?.({ ...run, botId: other }, ctx)).toBe(
      false,
    );
    await expect(allow(FRIENDS, `c${"0".repeat(32)}`)).rejects.toMatchObject({
      code: "bad_input",
    });
    // An allowed chat stays listed, and can be kept, without stored messages.
    await core.sql`delete from events where chat_id = ${FRIENDS}`;
    expect((await allow(FRIENDS))[0]).toMatchObject({
      id: FRIENDS,
      name: null,
      allowed: true,
    });
    expect((await allow()).every((c) => !c.allowed)).toBe(true);
  });

  it("sends nothing until approved, then exactly the text on the card", async () => {
    await allow(FRIENDS);
    expect(
      (await lineSendChats.run({}, { run, ctx, q: core.sql })).items,
    ).toEqual([
      { chatId: FRIENDS, chat: "Friends", chatKind: "group", people: [] },
    ]);
    const id = await propose();
    expect(await execute()).toBe(false);
    expect(sent).toEqual([]);
    const card = await services.proposals.get(id);
    expect(card.approval).toMatchObject({
      integration: "line",
      heading: "Send LINE message",
      target: { name: "Friends (group)" },
      rows: [{ label: "Message", new: "Yes, see you there!" }],
    });
    await services.proposals.approve(id);
    expect(await execute()).toBe(true);
    expect(sent).toEqual([
      { account: ACCOUNT, id, chatId: FRIENDS, text: "Yes, see you there!" },
    ]);
    expect(await services.proposals.get(id)).toMatchObject({
      state: "done",
      approval: { result: { itemRef: "line-99", outcome: "done" } },
    });
  });

  it("refuses a chat not picked, an empty text and hidden characters", async () => {
    await allow(FRIENDS);
    expect(await refusal(call(WORK, "hi"))).toContain("not_granted");
    for (const text of ["  ", "a\u202eb", "a\u0000b"])
      expect(await refusal(call(FRIENDS, text))).toContain("bad_input");
    expect(await refusal(call(FRIENDS, "two\nlines"))).toBeUndefined();
  });

  it("does not send an approved message once the chat is taken away", async () => {
    await allow(FRIENDS);
    const id = await propose();
    await services.proposals.approve(id);
    await allow();
    await execute();
    expect(sent).toEqual([]);
    expect(await services.proposals.get(id)).toMatchObject({
      state: "failed",
      failure: "not_allowed",
    });
  });

  it("stops at once when the outcome is unknown, and retries an outage", async () => {
    await allow(FRIENDS);
    const id = await propose();
    await services.proposals.approve(id);
    fail = "unconfirmed";
    await execute();
    const card = await services.proposals.get(id);
    expect(card).toMatchObject({ state: "failed", failure: "unconfirmed" });
    expect(card.failureText).toContain("may or may not have been sent");

    const refused = await propose("refused");
    await services.proposals.approve(refused);
    fail = "refused";
    await execute();
    const no = await services.proposals.get(refused);
    expect(no).toMatchObject({ state: "failed", failure: "refused" });
    expect(no.failureText).toContain("Nothing was sent");
    expect(no.approval?.attempts).toBe(1);

    const second = await propose("again");
    await services.proposals.approve(second);
    fail = "upstream_unavailable";
    await execute();
    expect((await services.proposals.get(second)).state).toBe("approved");
  });

  it("sends unencrypted only to a chat the owner allows it for", async () => {
    const plain = (...plainChatIds: string[]) =>
      services.bots.putLineChats(botId, { chatIds: [FRIENDS], plainChatIds });
    await allow(FRIENDS);
    await expect(plain(WORK)).rejects.toMatchObject({ code: "bad_input" });
    const id = await propose();
    await services.proposals.approve(id);
    plainOnly = true;
    await execute();
    const failed = await services.proposals.get(id);
    expect(failed).toMatchObject({ state: "failed", failure: "plain_only" });
    expect(failed.failureText).toContain("Nothing was sent");
    expect(failed.approval).toMatchObject({ allowPlain: false, attempts: 1 });
    expect(sent).toEqual([]);

    expect((await plain(FRIENDS))[0]).toMatchObject({ allowPlain: true });
    expect((await services.proposals.get(id)).approval?.allowPlain).toBe(true);
    await services.proposals.retry(id);
    // Taken back before it goes out: the setting at that moment counts.
    await allow(FRIENDS);
    await execute();
    expect((await services.proposals.get(id)).failure).toBe("plain_only");

    await plain(FRIENDS);
    await services.proposals.retry(id);
    await execute();
    expect(sent).toHaveLength(1);
    expect(await services.proposals.get(id)).toMatchObject({
      state: "done",
      approval: { result: { plain: true } },
    });
  });

  it("tags the people named in the text, and shows them on the card", async () => {
    const NAPAT = `u${"1".repeat(32)}`;
    const says = (id: string, sender: string, name: string, chat = FRIENDS) =>
      core.sql`
        insert into events (integration, account, external_id, chat_id, chat_kind, chat_name,
          sender_id, sender_name, from_owner, kind, body, sent_at)
        values ('line', ${ACCOUNT}, ${id}, ${chat}, 'group', 'Friends', ${sender},
          ${name}, ${sender.startsWith("u9")}, 'text', 'Hi', now())`;
    await says("p1", NAPAT, "Old name");
    await says("p2", NAPAT, "Napat");
    await says("p3", `u${"9".repeat(32)}`, "Me");
    await says("p4", `u${"2".repeat(32)}`, "Elsewhere", WORK);
    await allow(FRIENDS);
    expect(
      (await lineSendChats.run({}, { run, ctx, q: core.sql })).items,
    ).toMatchObject([{ people: ["Napat"] }]);

    const text = "@napat @Me @Elsewhere hi";
    const out = await call(FRIENDS, text);
    expect(out.items).toMatchObject([{ mentions: ["Napat"] }]);
    const id = (out.items[0] as { requestId: string }).requestId;
    expect((await services.proposals.get(id)).approval?.rows).toEqual([
      { label: "Message", old: null, new: text },
      { label: "Mentions", old: null, new: "Napat" },
    ]);
    // Who is tagged was settled on the card, whatever happens to names since.
    await says("p5", NAPAT, "New name");
    await services.proposals.approve(id);
    await execute();
    expect(sent).toMatchObject([
      { text, mentions: [{ start: 0, end: 6, userId: NAPAT }] },
    ]);

    await says("p6", `u${"3".repeat(32)}`, "New name");
    expect(await refusal(call(FRIENDS, "@New name hi"))).toContain(
      "ambiguous_name",
    );
  });

  it("does not take a sent message for the owner's words", async () => {
    await message("line-99", FRIENDS, "Friends", true);
    await message("own", FRIENDS, "Friends", true);
    await recordSent(core.sql, ACCOUNT, "line-99", botId);
    const rows = await core.sql<{ external_id: string; by: boolean }[]>`
      select e.external_id, exists (select 1 from line_sent_messages s
        where s.account = e.account and s.external_id = e.external_id) as by
      from events e where e.from_owner order by e.external_id`;
    expect(rows.map((r) => [r.external_id, r.by])).toEqual([
      ["line-99", true],
      ["own", false],
    ]);
    const { writeRead } = await import("../tools/integration-read.js");
    const seqs = await core.sql<{ seq: string }[]>`
      select seq from events where from_owner order by external_id`;
    await writeRead(core.sql, {
      runId: run.runId,
      integration: "line",
      source: "batch",
      readName: null,
      from: new Date(Date.now() - 60_000).toISOString(),
      to: new Date().toISOString(),
      messages: seqs.map((s) => ({
        seq: Number(s.seq),
        chatId: FRIENDS,
        late: false,
      })),
      leftOut: 0,
    });
    const source = await sourceOf(core.sql, run, {
      messageIds: ["line-99", "own"],
    });
    expect(source).toMatchObject({
      kind: "messages",
      messages: expect.arrayContaining([
        expect.objectContaining({ senderName: "brokk", fromOwner: false }),
        expect.objectContaining({ senderName: "Somchai", fromOwner: true }),
      ]),
    });
  });
});
