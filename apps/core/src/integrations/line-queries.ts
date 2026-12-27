// LINE read queries answered by brokk-core from the events table
// (addendum, "LINE read queries in brokk-core"). In Phase 2 they are
// functions with tests; Phase 3 offers them as bot tools through
// tools/integration-read.ts.
//
// Every call checks the bot's grant first: it must hold `read` on `line`.
// Phase 11: every query reads only the bot's user's account, found from the
// bot (never from the model's input).
//
// Edit and unsend events are not listed as messages; they change the
// original. An edited message shows its latest edit's text. An unsent
// message is listed with `unsent: true` and no text (open point 2: hidden
// from bots, kept until retention), and its image is not served. An
// `unreadable` event is listed with kind "unreadable", unless a readable
// copy with the plain id arrived later.

import type { DbClient } from "@brokk/db";
import {
  FETCH_IMAGE,
  IntegrationError,
  LINE_INTEGRATION,
  checkInput,
  type BinaryReadResult,
  type FieldSpecs,
  type Input,
  type ReadDescription,
} from "@brokk/integration-api";
import { errorType, getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { asDate } from "./dates.js";
import { checkGrant, type GrantReader } from "./grants.js";

/** The hard cap on `limit`. Phase 3 applies the per-run limit from check C2. */
export const MAX_LIMIT = 1000;

export const CHATS_ACTIVE = "chats_active";
export const MESSAGES_IN_CHAT = "messages_in_chat";
export const MESSAGES_IN_WINDOW = "messages_in_window";

const chatKind = {
  type: "enum",
  required: false,
  values: ["group", "direct"],
} as const;

/** The LINE reads brokk-core answers, declared in its registry with the interface's field types. */
export const LINE_CORE_READS: readonly ReadDescription[] = [
  {
    name: CHATS_ACTIVE,
    input: {
      since: { type: "timestamp", required: true },
      until: { type: "timestamp", required: false },
      chatKind,
    },
    output: "json",
  },
  {
    name: MESSAGES_IN_CHAT,
    input: {
      chatId: { type: "string", required: true, max: 200 },
      from: { type: "timestamp", required: true },
      to: { type: "timestamp", required: true },
      limit: { type: "integer", required: true, max: MAX_LIMIT },
    },
    output: "json",
  },
  {
    name: MESSAGES_IN_WINDOW,
    input: {
      from: { type: "timestamp", required: true },
      to: { type: "timestamp", required: true },
      chatKind,
      limit: { type: "integer", required: true, max: MAX_LIMIT },
    },
    output: "json",
  },
  {
    name: FETCH_IMAGE,
    input: { messageId: { type: "string", required: true, max: 200 } },
    output: "binary",
  },
];

export interface LineMessage {
  id: string;
  seq: number;
  chatId: string;
  chatKind: string;
  chatName: string | null;
  senderId: string;
  senderName: string | null;
  fromOwner: boolean;
  /** From the owner's account, but a bot wrote it and brokk sent it. */
  byBrokk?: boolean;
  mentionsOwner: boolean;
  kind: string;
  text: string | null;
  edited: boolean;
  unsent: boolean;
  hasImage: boolean;
  sentAt: string;
  storedAt: string;
}

export interface ActiveChat {
  chatId: string;
  chatKind: string;
  chatName: string | null;
  messageCount: number;
  lastSentAt: string;
}

/** What a query covered, for the coverage stamp (recorded by Phase 3). */
export interface Coverage {
  integration: string;
  from: string;
  to: string;
  /** Distinct messages given to the bot. */
  messages: number;
  /** Distinct chats among them. */
  chats: number;
}

export interface QueryResult<T> {
  result: T;
  coverage: Coverage;
}

export interface MessagesResult {
  messages: LineMessage[];
  omitted: number;
}

export interface ChatsResult {
  chats: ActiveChat[];
}

/** Fetches an image from brokk-line by its media_ref, in one account. */
export type ImageFetcher = (
  account: string,
  mediaRef: string,
) => Promise<BinaryReadResult>;

export interface LineQueriesDeps {
  sql: DbClient["sql"];
  grants: GrantReader;
  /** Calls brokk-line's own fetch_image. Missing when LINE is switched off. */
  fetchImage?: ImageFetcher;
  /**
   * Calls brokk-line's check_in: it fetches from LINE what arrived since
   * the last one and stores it. Asked before a bot reads LINE and before a
   * timer run, since brokk-line no longer stays connected (that stopped
   * LINE's notifications on the owner's phone).
   */
  checkIn?: (account: string) => Promise<unknown>;
}

/** A check-in this recent is used as it is: runs close together share one. */
export const CHECK_IN_FRESH_MS = 30_000;

const log = getLogger("line");

function specsOf(name: string): FieldSpecs {
  const d = LINE_CORE_READS.find((r) => r.name === name);
  if (!d) throw new IntegrationError("unknown_read");
  return d.input;
}

/** Checks input against the declared types; IntegrationError bad_input names the field. */
export function checkLineInput(name: string, input: unknown): Input {
  const checked = checkInput(specsOf(name), input);
  if (!checked.ok) throw new IntegrationError("bad_input", checked.field);
  const limit = checked.value["limit"];
  if (typeof limit === "number" && limit < 1) {
    throw new IntegrationError("bad_input", "limit");
  }
  return checked.value;
}

interface MessageRow {
  external_id: string;
  seq: string | number;
  chat_id: string;
  chat_kind: string;
  chat_name: string | null;
  sender_id: string;
  sender_name: string | null;
  from_owner: boolean;
  by_brokk: boolean;
  mentions_owner: boolean;
  kind: string;
  body: string | null;
  media_ref: string | null;
  sent_at: Date | string;
  stored_at: Date | string;
  edited_body: string | null;
  edited: boolean;
  unsent: boolean;
  total: string | number;
}

function toMessage(r: MessageRow): LineMessage {
  return {
    id: r.external_id,
    seq: Number(r.seq),
    chatId: r.chat_id,
    chatKind: r.chat_kind,
    chatName: r.chat_name,
    senderId: r.sender_id,
    senderName: r.sender_name,
    fromOwner: r.from_owner,
    byBrokk: r.by_brokk,
    mentionsOwner: r.mentions_owner,
    kind: r.kind,
    text: r.unsent ? null : r.edited ? r.edited_body : r.body,
    edited: r.edited,
    unsent: r.unsent,
    hasImage: r.kind === "image" && r.media_ref !== null,
    sentAt: asDate(r.sent_at).toISOString(),
    storedAt: asDate(r.stored_at).toISOString(),
  };
}

function iso(value: unknown): string {
  return new Date(String(value)).toISOString();
}

export class LineQueries {
  private readonly sql: DbClient["sql"];
  private readonly grants: GrantReader;
  private readonly fetcher: ImageFetcher | undefined;
  private readonly checker: ((account: string) => Promise<unknown>) | undefined;
  /** Per account: the check-in under way, and when the last one worked. */
  private readonly checking = new Map<string, Promise<void>>();
  private readonly checkedAt = new Map<string, number>();

  constructor(deps: LineQueriesDeps) {
    this.sql = deps.sql;
    this.grants = deps.grants;
    this.fetcher = deps.fetchImage;
    this.checker = deps.checkIn;
  }

  /** The account of the bot's user (Phase 11); `not_found` for no such bot. */
  private async accountOf(botId: string): Promise<string> {
    const rows = await this.sql<{ user_id: string }[]>`
      select user_id from bots where id = ${botId}`;
    const account = rows[0]?.user_id;
    if (!account) throw new IntegrationError("not_found");
    return account;
  }

  /** Checks the grant, checks in, and answers the account to read. */
  private async allow(botId: string): Promise<string> {
    await checkGrant(this.grants, botId, LINE_INTEGRATION, "read");
    const account = await this.accountOf(botId);
    await this.checkIn(account);
    return account;
  }

  /**
   * Has brokk-line store what arrived since the account's last check-in.
   * One at a time per account, and not again within CHECK_IN_FRESH_MS. A
   * failed check-in is logged and the read goes on with what is stored (the
   * coverage stamp shows the gap).
   */
  async checkIn(account: string): Promise<void> {
    const checker = this.checker;
    if (!checker) return;
    const last = this.checkedAt.get(account) ?? Number.NEGATIVE_INFINITY;
    if (now().getTime() - last < CHECK_IN_FRESH_MS) return;
    let running = this.checking.get(account);
    if (!running) {
      running = checker(account)
        .then(() => {
          this.checkedAt.set(account, now().getTime());
        })
        .catch((err: unknown) => {
          log.warn("line.check_in_failed", {
            "error.type":
              err instanceof IntegrationError ? err.code : errorType(err),
          });
        })
        .finally(() => {
          this.checking.delete(account);
        });
      this.checking.set(account, running);
    }
    await running;
  }

  /** Before a run: a check-in when the bot holds anything on LINE. */
  async checkInFor(botId: string): Promise<void> {
    const caps = await this.grants.capabilities(botId, LINE_INTEGRATION);
    if (caps && caps.length > 0)
      await this.checkIn(await this.accountOf(botId));
  }

  /** Chats with messages sent since `since` (and before `until`), newest first. */
  async chatsActive(
    botId: string,
    rawInput: unknown,
  ): Promise<QueryResult<ChatsResult>> {
    const account = await this.allow(botId);
    const input = checkLineInput(CHATS_ACTIVE, rawInput);
    const since = iso(input["since"]);
    const until =
      input["until"] === undefined ? now().toISOString() : iso(input["until"]);
    const kind = (input["chatKind"] as string | undefined) ?? null;

    const rows = await this.sql<
      {
        chat_id: string;
        chat_kind: string;
        chat_name: string | null;
        message_count: number;
        last_sent_at: Date | string;
      }[]
    >`
      select e.chat_id,
             (array_agg(e.chat_kind order by e.sent_at desc, e.seq desc))[1] as chat_kind,
             (array_agg(e.chat_name order by e.sent_at desc, e.seq desc)
                filter (where e.chat_name is not null))[1] as chat_name,
             count(*)::int as message_count,
             max(e.sent_at) as last_sent_at
      from events e
      where e.integration = ${LINE_INTEGRATION}
        and e.account = ${account}
        and e.edit_of is null
        and e.kind <> 'unsend'
        and e.sent_at >= ${since} and e.sent_at < ${until}
        and (${kind}::text is null or e.chat_kind = ${kind})
        and not (e.kind = 'unreadable' and exists (
          select 1 from events r
          where r.integration = e.integration
            and r.account = e.account
            and r.external_id = split_part(e.external_id, ':', 1)))
      group by e.chat_id
      order by max(e.sent_at) desc, e.chat_id`;

    const chats = rows.map((r) => ({
      chatId: r.chat_id,
      chatKind: r.chat_kind,
      chatName: r.chat_name,
      messageCount: r.message_count,
      lastSentAt: asDate(r.last_sent_at).toISOString(),
    }));
    return {
      result: { chats },
      coverage: {
        integration: LINE_INTEGRATION,
        from: since,
        to: until,
        messages: chats.reduce((n, c) => n + c.messageCount, 0),
        chats: chats.length,
      },
    };
  }

  /** Messages in one chat sent in [from, to): the newest `limit`, in time order. */
  async messagesInChat(
    botId: string,
    rawInput: unknown,
  ): Promise<QueryResult<MessagesResult>> {
    const account = await this.allow(botId);
    const input = checkLineInput(MESSAGES_IN_CHAT, rawInput);
    return this.messages(
      account,
      iso(input["from"]),
      iso(input["to"]),
      input["limit"] as number,
      input["chatId"] as string,
      null,
    );
  }

  /** Messages across chats sent in [from, to): the newest `limit`, in time order. */
  async messagesInWindow(
    botId: string,
    rawInput: unknown,
  ): Promise<QueryResult<MessagesResult>> {
    const account = await this.allow(botId);
    const input = checkLineInput(MESSAGES_IN_WINDOW, rawInput);
    return this.messages(
      account,
      iso(input["from"]),
      iso(input["to"]),
      input["limit"] as number,
      null,
      (input["chatKind"] as string | undefined) ?? null,
    );
  }

  private async messages(
    account: string,
    from: string,
    to: string,
    limit: number,
    chatId: string | null,
    kind: string | null,
  ): Promise<QueryResult<MessagesResult>> {
    const rows = await this.sql<MessageRow[]>`
      select e.external_id, e.seq, e.chat_id, e.chat_kind, e.chat_name,
             e.sender_id, e.sender_name, e.from_owner, e.mentions_owner,
             e.kind, e.body, e.media_ref, e.sent_at, e.stored_at,
             ed.body as edited_body,
             (ed.external_id is not null) as edited,
             exists (
               select 1 from events u
               where u.integration = e.integration
                 and u.account = e.account
                 and u.edit_of = e.external_id
                 and u.kind = 'unsend') as unsent,
             exists (
               select 1 from line_sent_messages s
               where s.account = e.account
                 and s.external_id = e.external_id) as by_brokk,
             count(*) over () as total
      from events e
      left join lateral (
        select x.external_id, x.body from events x
        where x.integration = e.integration
          and x.account = e.account
          and x.edit_of = e.external_id
          and x.kind <> 'unsend'
        order by x.sent_at desc, x.seq desc
        limit 1) ed on true
      where e.integration = ${LINE_INTEGRATION}
        and e.account = ${account}
        and e.edit_of is null
        and e.kind <> 'unsend'
        and e.sent_at >= ${from} and e.sent_at < ${to}
        and (${chatId}::text is null or e.chat_id = ${chatId})
        and (${kind}::text is null or e.chat_kind = ${kind})
        and not (e.kind = 'unreadable' and exists (
          select 1 from events r
          where r.integration = e.integration
            and r.account = e.account
            and r.external_id = split_part(e.external_id, ':', 1)))
      order by e.sent_at desc, e.seq desc
      limit ${limit}`;

    const total = rows.length > 0 ? Number(rows[0]?.total) : 0;
    const messages = rows.map(toMessage).reverse();
    return {
      result: { messages, omitted: total - messages.length },
      coverage: {
        integration: LINE_INTEGRATION,
        from,
        to,
        messages: new Set(messages.map((m) => m.id)).size,
        chats: new Set(messages.map((m) => m.chatId)).size,
      },
    };
  }

  /**
   * The image of one message. brokk-core finds the event, checks it is an
   * image that was not unsent, and asks brokk-line for its media_ref.
   * Grants are per integration in this phase, so a bot holding `read` on
   * `line` is covered for every chat.
   */
  async fetchImage(
    botId: string,
    rawInput: unknown,
  ): Promise<BinaryReadResult> {
    const account = await this.allow(botId);
    const input = checkLineInput(FETCH_IMAGE, rawInput);
    const rows = await this.sql<
      { media_ref: string | null; unsent: boolean }[]
    >`
      select e.media_ref,
             exists (
               select 1 from events u
               where u.integration = e.integration
                 and u.account = e.account
                 and u.edit_of = e.external_id
                 and u.kind = 'unsend') as unsent
      from events e
      where e.integration = ${LINE_INTEGRATION}
        and e.account = ${account}
        and e.external_id = ${input["messageId"] as string}
        and e.kind = 'image'`;
    const row = rows[0];
    if (!row || row.unsent || row.media_ref === null) {
      throw new IntegrationError("media_missing");
    }
    if (!this.fetcher) throw new IntegrationError("unavailable");
    return this.fetcher(account, row.media_ref);
  }
}
