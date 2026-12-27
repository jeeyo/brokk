// Feed posts and alerts: storing them with their stamp, and reading them for
// the API.

import { now } from "../clock.js";
import { beforeTime, clampLimit } from "../requests/store.js";
import { iso, isoOrNull, json, num, type Q } from "../runs/sql.js";
import {
  ServiceError,
  type AlertFilter,
  type AlertView,
  type Coverage,
  type FeedFilter,
  type FeedItemView,
  type WrongMarkView,
} from "../services.js";
import { stampView } from "./coverage-stamp.js";

export const FEED_TEXT_MAX = 20_000;
export const ALERT_TEXT_MAX = 4_000;
export const DRAFT_MAX = 2_000;
export const ALERT_TITLE_MAX = 80;

export async function insertFeedPost(
  q: Q,
  p: {
    botId: string;
    runId: string | null;
    text: string;
    coverage: Coverage;
    handoffRequestId?: string | null;
  },
): Promise<string> {
  const rows = await q<{ id: string }[]>`
    insert into feed_posts (bot_id, run_id, text, coverage, handoff_request_id, created_at)
    values (${p.botId}, ${p.runId}, ${p.text}, ${json(p.coverage)}::jsonb,
      ${p.handoffRequestId ?? null}, ${iso(now())}::timestamptz)
    returning id`;
  return (rows[0] as { id: string }).id;
}

export async function insertAlert(
  q: Q,
  a: {
    botId: string;
    runId: string | null;
    text: string;
    draftReply: string | null;
    sourceSeqs: number[];
    coverage: Coverage;
    /** Phase 6: a short title, at most 80 characters. */
    title?: string | null;
  },
): Promise<string> {
  const rows = await q<{ id: string }[]>`
    insert into alerts (bot_id, run_id, title, text, draft_reply, source_event_seqs, coverage, created_at)
    values (${a.botId}, ${a.runId}, ${a.title ?? null}, ${a.text}, ${a.draftReply}, ${a.sourceSeqs}::bigint[],
      ${json(a.coverage)}::jsonb, ${iso(now())}::timestamptz)
    returning id`;
  return (rows[0] as { id: string }).id;
}

interface WrongRow {
  id: string;
  run_id: string;
  target_kind: WrongMarkView["targetKind"];
  target_id: string;
  note: string | null;
  created_at: string;
}

export function wrongView(r: WrongRow): WrongMarkView {
  return {
    id: r.id,
    runId: r.run_id,
    targetKind: r.target_kind,
    targetId: r.target_id,
    note: r.note,
    createdAt: isoOrNull(r.created_at) as string,
  };
}

async function wrongFor(
  q: Q,
  kind: string,
  ids: string[],
): Promise<Map<string, WrongMarkView>> {
  if (ids.length === 0) return new Map();
  const rows = await q<WrongRow[]>`
    select * from wrong_marks where target_kind = ${kind} and target_id = any(${ids}::uuid[])`;
  return new Map(rows.map((r) => [r.target_id, wrongView(r)]));
}

interface FeedRow {
  id: string;
  bot_id: string;
  bot_name: string;
  run_id: string | null;
  text: string;
  coverage: Coverage;
  handoff_request_id: string | null;
  /** Phase 9: the turn showing it in the bot's conversation. */
  turn_seq: number | null;
  created_at: string;
}

export interface OutputDeps {
  timeZone: string;
  messageLimit: number;
}

export async function listFeed(
  q: Q,
  f: FeedFilter,
  d: OutputDeps,
): Promise<FeedItemView[]> {
  const before = await beforeTime(q, "feed_posts", f.before);
  const rows = await q<FeedRow[]>`
    select p.*, b.name as bot_name,
      (select t.seq from conversation_turns t where t.feed_post_id = p.id limit 1) as turn_seq
    from feed_posts p join bots b on b.id = p.bot_id
    where (${f.botId ?? null}::uuid is null or p.bot_id = ${f.botId ?? null}::uuid)
      and (${f.userId ?? null}::uuid is null or b.user_id = ${f.userId ?? null}::uuid)
      and (${before}::timestamptz is null or p.created_at < ${before}::timestamptz)
    order by p.created_at desc, p.id desc limit ${clampLimit(f.limit)}`;
  const wrong = await wrongFor(
    q,
    "feed_post",
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({
    id: r.id,
    botId: r.bot_id,
    botName: r.bot_name,
    runId: r.run_id,
    text: r.text,
    stamp: stampView(r.coverage, d.timeZone, d.messageLimit),
    wrong: wrong.get(r.id) ?? null,
    handoffRequestId: r.handoff_request_id,
    turnSeq: r.turn_seq,
    createdAt: isoOrNull(r.created_at) as string,
  }));
}

interface AlertRow {
  id: string;
  bot_id: string;
  bot_name: string;
  run_id: string | null;
  title: string | null;
  text: string;
  draft_reply: string | null;
  source_event_seqs: (string | number)[];
  coverage: Coverage;
  read_at: string | null;
  /** Phase 9: the turn showing it in the bot's conversation. */
  turn_seq: number | null;
  created_at: string;
}

async function alertViews(
  q: Q,
  rows: AlertRow[],
  d: OutputDeps,
): Promise<AlertView[]> {
  const seqs = [
    ...new Set(rows.flatMap((r) => r.source_event_seqs.map(Number))),
  ];
  const sources = new Map<number, AlertView["sources"][number]>();
  if (seqs.length) {
    // The latest edit's text, and no text for an unsent message, as the LINE reads show it.
    const ev = await q<
      {
        seq: string;
        chat_name: string | null;
        sender_name: string | null;
        sent_at: string;
        text: string | null;
      }[]
    >`
      select e.seq, e.chat_name, e.sender_name, e.sent_at,
        case when exists (select 1 from events u where u.integration = e.integration
                            and u.account = e.account
                            and u.edit_of = e.external_id and u.kind = 'unsend') then null
             else coalesce((select x.body from events x where x.integration = e.integration
                             and x.account = e.account
                             and x.edit_of = e.external_id and x.kind <> 'unsend'
                             order by x.sent_at desc, x.seq desc limit 1), e.body) end as text
      from events e where e.seq = any(${seqs}::bigint[])`;
    for (const e of ev) {
      sources.set(num(e.seq), {
        chatName: e.chat_name,
        senderName: e.sender_name,
        sentAt: isoOrNull(e.sent_at) as string,
        text: e.text,
      });
    }
  }
  const wrong = await wrongFor(
    q,
    "alert",
    rows.map((r) => r.id),
  );
  return rows.map((r) => ({
    id: r.id,
    botId: r.bot_id,
    botName: r.bot_name,
    runId: r.run_id,
    title: r.title,
    text: r.text,
    stamp: stampView(r.coverage, d.timeZone, d.messageLimit),
    wrong: wrong.get(r.id) ?? null,
    createdAt: isoOrNull(r.created_at) as string,
    draftReply: r.draft_reply,
    sources: r.source_event_seqs.map(Number).flatMap((s) => {
      const source = sources.get(s);
      return source ? [source] : [];
    }),
    readAt: isoOrNull(r.read_at),
    turnSeq: r.turn_seq,
  }));
}

export async function listAlerts(
  q: Q,
  f: AlertFilter,
  d: OutputDeps,
): Promise<AlertView[]> {
  const before = await beforeTime(q, "alerts", f.before);
  const rows = await q<AlertRow[]>`
    select a.*, b.name as bot_name,
      (select t.seq from conversation_turns t where t.alert_id = a.id limit 1) as turn_seq
    from alerts a join bots b on b.id = a.bot_id
    where (${f.botId ?? null}::uuid is null or a.bot_id = ${f.botId ?? null}::uuid)
      and (${f.userId ?? null}::uuid is null or b.user_id = ${f.userId ?? null}::uuid)
      and (${f.unread === true} = false or a.read_at is null)
      and (${before}::timestamptz is null or a.created_at < ${before}::timestamptz)
    order by a.created_at desc, a.id desc limit ${clampLimit(f.limit)}`;
  return alertViews(q, rows, d);
}

export async function markAlertRead(
  q: Q,
  id: string,
  d: OutputDeps,
): Promise<AlertView> {
  await q`update alerts set read_at = coalesce(read_at, ${iso(now())}::timestamptz) where id = ${id}`;
  const rows = await q<AlertRow[]>`
    select a.*, b.name as bot_name,
      (select t.seq from conversation_turns t where t.alert_id = a.id limit 1) as turn_seq
    from alerts a join bots b on b.id = a.bot_id where a.id = ${id}`;
  if (!rows[0]) throw new ServiceError("not_found");
  return (await alertViews(q, rows, d))[0] as AlertView;
}
