// FreshRSS reads answered by brokk-core from the events table (Phase 10
// addendum, "In brokk-core"). Each checks the bot's grant first: it must
// hold `read` on `freshrss`.
//
// An article's event body is "title\nlink\n\ntext" (brokk-freshrss's
// mapping). Lists give each article's first EXCERPT_CHARS characters, so
// many fit in a run's prompt; `article` gives the whole text.

import {
  FRESHRSS_INTEGRATION,
  IntegrationError,
  checkInput,
  type FieldSpecs,
  type Input,
  type ReadDescription,
} from "@brokk/integration-api";
import { now } from "../clock.js";
import { quotedTime } from "../schedules/time.js";
import { asDate } from "./dates.js";
import { checkGrant, type GrantReader } from "./grants.js";
import type { LineMessage } from "./line-queries.js";

export const FEEDS_ACTIVE = "feeds_active";
export const ARTICLES_IN_WINDOW = "articles_in_window";
export const ARTICLE = "article";

/** Characters of an article's text in lists and batches. */
export const EXCERPT_CHARS = 1_500;
/** Articles in one FreshRSS batch, newest first; the rest are left out. */
export const FRESHRSS_BATCH_LIMIT = 100;
export const MAX_ARTICLES = 200;

export const FRESHRSS_CORE_READS: readonly ReadDescription[] = [
  {
    name: FEEDS_ACTIVE,
    input: {
      since: { type: "timestamp", required: true },
      until: { type: "timestamp", required: false },
    },
    output: "json",
  },
  {
    name: ARTICLES_IN_WINDOW,
    input: {
      from: { type: "timestamp", required: true },
      to: { type: "timestamp", required: true },
      feedId: { type: "string", required: false, max: 200 },
      limit: { type: "integer", required: true, max: MAX_ARTICLES },
    },
    output: "json",
  },
  {
    name: ARTICLE,
    input: { id: { type: "string", required: true, max: 300 } },
    output: "json",
  },
];

function specsOf(name: string): FieldSpecs {
  const d = FRESHRSS_CORE_READS.find((r) => r.name === name);
  if (!d) throw new IntegrationError("unknown_read");
  return d.input;
}

export function checkFreshrssInput(name: string, input: unknown): Input {
  const checked = checkInput(specsOf(name), input);
  if (!checked.ok) throw new IntegrationError("bad_input", checked.field);
  const limit = checked.value["limit"];
  if (typeof limit === "number" && limit < 1)
    throw new IntegrationError("bad_input", "limit");
  return checked.value;
}

/** An article's stored body split into title, link and text. */
export function splitArticle(body: string | null): {
  title: string;
  url: string | null;
  text: string;
} {
  const [head = "", rest = ""] = (body ?? "").split(/\n\n([\s\S]*)/, 2);
  const [title = "", second] = head.split("\n");
  return {
    title,
    url: second && /^https?:\/\//.test(second) ? second : null,
    text: rest,
  };
}

/**
 * An article as a bot sees it, in a batch or a list: the excerpt, and
 * `more: true` when the text goes on (read it with read_freshrss_article).
 */
export function articleItem(
  m: Pick<
    LineMessage,
    "id" | "chatId" | "chatName" | "senderName" | "senderId" | "text" | "sentAt"
  >,
  tz: string,
  full = false,
): Record<string, unknown> {
  const a = splitArticle(m.text);
  const cut = !full && a.text.length > EXCERPT_CHARS;
  return {
    id: m.id,
    feed: m.chatName ?? m.chatId,
    feedId: m.chatId,
    ...(m.senderName && m.senderName !== m.chatName
      ? { author: m.senderName }
      : {}),
    title: a.title,
    ...(a.url ? { url: a.url } : {}),
    publishedAt: quotedTime(new Date(m.sentAt), tz),
    text: cut ? a.text.slice(0, EXCERPT_CHARS) : a.text,
    ...(cut ? { more: true } : {}),
  };
}

export interface ArticleRow {
  id: string;
  seq: number;
  chatId: string;
  chatName: string | null;
  senderId: string;
  senderName: string | null;
  text: string | null;
  sentAt: string;
  storedAt: string;
}

export interface FeedActive {
  feedId: string;
  feed: string | null;
  articles: number;
  lastPublishedAt: string;
}

type Sql = <T>(
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<T>;

function iso(value: unknown): string {
  return new Date(String(value)).toISOString();
}

export class FreshrssQueries {
  constructor(
    private readonly q: Sql,
    private readonly grants: GrantReader,
  ) {}

  /** Checks the grant and answers the bot's user's account (Phase 11). */
  private async allow(botId: string): Promise<string> {
    await checkGrant(this.grants, botId, FRESHRSS_INTEGRATION, "read");
    const rows = await this.q<{ user_id: string }[]>`
      select user_id from bots where id = ${botId}`;
    const account = rows[0]?.user_id;
    if (!account) throw new IntegrationError("not_found");
    return account;
  }

  /** Feeds with articles published since `since` (and before `until`), newest first. */
  async feedsActive(
    botId: string,
    raw: unknown,
  ): Promise<{ feeds: FeedActive[]; from: string; to: string }> {
    const account = await this.allow(botId);
    const input = checkFreshrssInput(FEEDS_ACTIVE, raw);
    const from = iso(input["since"]);
    const to =
      input["until"] === undefined ? now().toISOString() : iso(input["until"]);
    const rows = await this.q<
      {
        chat_id: string;
        chat_name: string | null;
        n: number;
        last: Date | string;
      }[]
    >`
      select chat_id,
             (array_agg(chat_name order by sent_at desc, seq desc)
                filter (where chat_name is not null))[1] as chat_name,
             count(*)::int as n, max(sent_at) as last
      from events
      where integration = ${FRESHRSS_INTEGRATION}
        and account = ${account}
        and sent_at >= ${from} and sent_at < ${to}
      group by chat_id
      order by max(sent_at) desc, chat_id`;
    return {
      feeds: rows.map((r) => ({
        feedId: r.chat_id,
        feed: r.chat_name,
        articles: r.n,
        lastPublishedAt: asDate(r.last).toISOString(),
      })),
      from,
      to,
    };
  }

  /** Articles published in [from, to), optionally in one feed: the newest `limit`, in time order. */
  async articlesInWindow(
    botId: string,
    raw: unknown,
  ): Promise<{
    articles: ArticleRow[];
    omitted: number;
    from: string;
    to: string;
  }> {
    const account = await this.allow(botId);
    const input = checkFreshrssInput(ARTICLES_IN_WINDOW, raw);
    const from = iso(input["from"]);
    const to = iso(input["to"]);
    const feed = (input["feedId"] as string | undefined) ?? null;
    const limit = input["limit"] as number;
    const rows = await this.q<
      (Omit<ArticleRow, "sentAt" | "storedAt"> & {
        sent_at: Date | string;
        stored_at: Date | string;
        total: number;
      })[]
    >`
      select * from (
        select external_id as id, seq::int as seq, chat_id as "chatId", chat_name as "chatName",
               sender_id as "senderId", sender_name as "senderName", body as text,
               sent_at, stored_at, count(*) over ()::int as total
        from events
        where integration = ${FRESHRSS_INTEGRATION}
          and account = ${account}
          and sent_at >= ${from} and sent_at < ${to}
          and (${feed}::text is null or chat_id = ${feed})
        order by sent_at desc, seq desc
        limit ${limit}
      ) x order by sent_at, seq`;
    return {
      articles: rows.map(({ sent_at, stored_at, total: _t, ...r }) => ({
        ...r,
        sentAt: asDate(sent_at).toISOString(),
        storedAt: asDate(stored_at).toISOString(),
      })),
      omitted: Math.max(0, (rows[0]?.total ?? 0) - rows.length),
      from,
      to,
    };
  }

  /** One article with its whole text, or undefined. */
  async article(botId: string, raw: unknown): Promise<ArticleRow | undefined> {
    const account = await this.allow(botId);
    const input = checkFreshrssInput(ARTICLE, raw);
    const rows = await this.q<
      (Omit<ArticleRow, "sentAt" | "storedAt"> & {
        sent_at: Date | string;
        stored_at: Date | string;
      })[]
    >`
      select external_id as id, seq::int as seq, chat_id as "chatId", chat_name as "chatName",
             sender_id as "senderId", sender_name as "senderName", body as text,
             sent_at, stored_at
      from events
      where integration = ${FRESHRSS_INTEGRATION} and account = ${account}
        and external_id = ${input["id"] as string}`;
    const r = rows[0];
    if (!r) return undefined;
    const { sent_at, stored_at, ...rest } = r;
    return {
      ...rest,
      sentAt: asDate(sent_at).toISOString(),
      storedAt: asDate(stored_at).toISOString(),
    };
  }
}
