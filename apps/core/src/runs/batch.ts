// Batches handed to timer and trigger runs (addendum, "Batch and coverage
// mark" and "Collection"), and moving a timer's coverage mark after a run
// that succeeded.

import { FRESHRSS_INTEGRATION } from "@brokk/integration-api";
import { now } from "../clock.js";
import { FRESHRSS_BATCH_LIMIT } from "../integrations/freshrss-queries.js";
import type { LineMessage } from "../integrations/line-queries.js";
import { createMarks, eventIntegrations } from "../schedules/store.js";
import { isLate, writeRead } from "../tools/integration-read.js";
import { iso, isoOrNull, num, type Q } from "./sql.js";

/**
 * Phase 10: the most events one integration's batch takes, newest first.
 * FreshRSS articles are long, so fewer fit in a run's prompt.
 */
export function batchCap(integration: string): number {
  return integration === FRESHRSS_INTEGRATION
    ? FRESHRSS_BATCH_LIMIT
    : Number.POSITIVE_INFINITY;
}

/** What one integration's batch gave the run, for the prompt. */
export interface GivenBatch {
  integration: string;
  messages: LineMessage[];
  windowFrom: string;
  windowTo: string;
  leftOut: number;
  late: number;
}

interface MessageRow {
  external_id: string;
  seq: string;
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
  sent_at: string;
  stored_at: string;
  edited_body: string | null;
  edited: boolean;
  unsent: boolean;
}

/** The account a bot's batches read: its user's (Phase 11). */
export async function botAccount(q: Q, botId: string): Promise<string> {
  const rows = await q<{ user_id: string }[]>`
    select user_id from bots where id = ${botId}`;
  const account = rows[0]?.user_id;
  if (!account) throw new Error("bot_missing");
  return account;
}

/** Original messages by seq, with edits and unsends applied as the LINE reads do, in time order. */
export async function loadMessages(
  q: Q,
  seqs: readonly number[],
): Promise<LineMessage[]> {
  if (seqs.length === 0) return [];
  const rows = await q<MessageRow[]>`
    select e.external_id, e.seq, e.chat_id, e.chat_kind, e.chat_name, e.sender_id, e.sender_name,
           e.from_owner, e.mentions_owner, e.kind, e.body, e.media_ref, e.sent_at, e.stored_at,
           ed.body as edited_body, (ed.external_id is not null) as edited,
           exists (select 1 from events u where u.integration = e.integration
                     and u.account = e.account
                     and u.edit_of = e.external_id and u.kind = 'unsend') as unsent,
           (e.integration = 'line' and exists (select 1 from line_sent_messages s
                     where s.account = e.account and s.external_id = e.external_id)) as by_brokk
    from events e
    left join lateral (
      select x.external_id, x.body from events x
      where x.integration = e.integration and x.account = e.account
        and x.edit_of = e.external_id and x.kind <> 'unsend'
      order by x.sent_at desc, x.seq desc limit 1) ed on true
    where e.seq = any(${[...seqs]}::bigint[])
    order by e.sent_at, e.seq`;
  return rows.map((r) => ({
    id: r.external_id,
    seq: num(r.seq),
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
    sentAt: isoOrNull(r.sent_at) as string,
    storedAt: isoOrNull(r.stored_at) as string,
  }));
}

/**
 * Original messages after a timer's mark: those stored after it, and older
 * ones an edit or unsend after it changed. Newest first.
 */
async function candidatesAfter(
  q: Q,
  integration: string,
  account: string,
  mark: number,
): Promise<number[]> {
  const rows = await q<{ seq: string }[]>`
    select seq from (
      select e.seq from events e
      where e.integration = ${integration} and e.account = ${account}
        and e.seq > ${mark}
        and e.edit_of is null and e.kind <> 'unsend'
      union
      select o.seq from events x
      join events o on o.integration = x.integration and o.account = x.account
        and o.external_id = x.edit_of
      where x.integration = ${integration} and x.account = ${account}
        and x.seq > ${mark} and x.edit_of is not null
        and o.edit_of is null
    ) c order by seq desc`;
  return rows.map((r) => num(r.seq));
}

/** Builds and records a timer run's batch, one per event-source integration the bot holds `events` on. */
export async function buildTimerBatch(
  q: Q,
  run: { id: string; bot_id: string; timer_id: string; started_at: string },
  o: { messageLimit: number; lateMinutes: number },
): Promise<GivenBatch[]> {
  const integrations = await eventIntegrations(q, run.bot_id);
  // Phase 11: only the bot's user's account.
  const account = await botAccount(q, run.bot_id);
  await createMarks(q, run.timer_id, integrations);
  const marks = await q<
    { integration: string; seq: string; boundary_at: string }[]
  >`
    select integration, seq, boundary_at from timer_marks
    where timer_id = ${run.timer_id} and integration = any(${integrations}::text[])
    order by integration`;
  const start = isoOrNull(run.started_at) as string;
  let remaining = o.messageLimit;
  const out: GivenBatch[] = [];
  let firstBatch: string | undefined;
  for (const m of marks) {
    const all = await candidatesAfter(q, m.integration, account, num(m.seq));
    const given = all.slice(
      0,
      Math.max(0, Math.min(remaining, batchCap(m.integration))),
    );
    remaining -= given.length;
    const leftOut = all.length - given.length;
    const windowFrom = isoOrNull(m.boundary_at) as string;
    const b = await q<{ id: string }[]>`
      insert into batches (timer_id, integration, status, opened_at, left_out, window_from, window_to)
      values (${run.timer_id}, ${m.integration}, 'started', ${start}::timestamptz, ${leftOut},
        ${windowFrom}::timestamptz, ${start}::timestamptz)
      returning id`;
    const batchId = (b[0] as { id: string }).id;
    firstBatch ??= batchId;
    if (given.length) {
      await q`
        insert into batch_events (batch_id, event_seq)
        select ${batchId}, s from unnest(${given}::bigint[]) s`;
    }
    const messages = await loadMessages(q, given);
    await writeRead(q, {
      runId: run.id,
      integration: m.integration,
      source: "batch",
      readName: null,
      from: windowFrom,
      to: start,
      messages: messages.map((x) => ({
        seq: x.seq,
        chatId: x.chatId,
        late: isLate(x, o.lateMinutes),
      })),
      leftOut,
    });
    out.push({
      integration: m.integration,
      messages,
      windowFrom,
      windowTo: start,
      leftOut,
      late: messages.filter((x) => isLate(x, o.lateMinutes)).length,
    });
  }
  if (firstBatch)
    await q`update runs set batch_id = ${firstBatch} where id = ${run.id}`;
  return out;
}

/** Freezes a trigger run's batch: it takes no more events; the limit applies newest first. */
export async function freezeTriggerBatch(
  q: Q,
  run: { id: string; batch_id: string },
  o: { messageLimit: number; lateMinutes: number },
): Promise<GivenBatch[]> {
  const b = await q<{ integration: string }[]>`
    update batches set status = 'started' where id = ${run.batch_id} returning integration`;
  if (!b[0]) return [];
  const integration = b[0].integration;
  const seqs = (
    await q<{ event_seq: string }[]>`
      select event_seq from batch_events where batch_id = ${run.batch_id} order by event_seq desc`
  ).map((r) => num(r.event_seq));
  const given = seqs.slice(0, Math.min(o.messageLimit, batchCap(integration)));
  const leftOut = seqs.length - given.length;
  const messages = await loadMessages(q, given);
  const onTime = messages.filter((m) => !isLate(m, o.lateMinutes));
  const basis = onTime.length ? onTime : messages;
  const times = basis.map((m) => new Date(m.sentAt).getTime());
  const fallback = iso(now());
  const windowFrom = times.length
    ? new Date(Math.min(...times)).toISOString()
    : fallback;
  const windowTo = times.length
    ? new Date(Math.max(...times)).toISOString()
    : fallback;
  await q`
    update batches set left_out = ${leftOut}, window_from = ${windowFrom}::timestamptz,
      window_to = ${windowTo}::timestamptz
    where id = ${run.batch_id}`;
  await writeRead(q, {
    runId: run.id,
    integration,
    source: "batch",
    readName: null,
    from: windowFrom,
    to: windowTo,
    messages: messages.map((x) => ({
      seq: x.seq,
      chatId: x.chatId,
      late: isLate(x, o.lateMinutes),
    })),
    leftOut,
  });
  return [
    {
      integration,
      messages,
      windowFrom,
      windowTo,
      leftOut,
      late: messages.length - onTime.length,
    },
  ];
}

/**
 * After a timer run succeeded: each mark moves to the highest seq the batch
 * covered (including edits that brought older messages in), and its
 * boundary to that event's `stored_at`. With nothing in the batch it stays.
 */
export async function moveMarks(
  q: Q,
  runId: string,
  timerId: string,
): Promise<void> {
  const reads = await q<
    { integration: string; event_seqs: (string | number)[] }[]
  >`
    select integration, event_seqs from run_reads where run_id = ${runId} and source = 'batch'`;
  for (const r of reads) {
    const seqs = r.event_seqs.map(Number);
    if (seqs.length === 0) continue;
    const mark = await q<{ seq: string }[]>`
      select seq from timer_marks where timer_id = ${timerId} and integration = ${r.integration} for update`;
    if (!mark[0]) continue;
    const top = await q<{ seq: string; stored_at: string }[]>`
      select x.seq, x.stored_at from events x
      where x.integration = ${r.integration} and x.seq > ${num(mark[0].seq)}
        and x.account = (select b.user_id from timers t join bots b on b.id = t.bot_id
                         where t.id = ${timerId})
        and (x.seq = any(${seqs}::bigint[])
             or x.edit_of in (select external_id from events o
                              where o.seq = any(${seqs}::bigint[])
                                and o.account = x.account))
      order by x.seq desc limit 1`;
    if (!top[0]) continue;
    await q`
      update timer_marks set seq = ${num(top[0].seq)}, boundary_at = ${isoOrNull(top[0].stored_at)}::timestamptz,
        updated_at = ${iso(now())}::timestamptz
      where timer_id = ${timerId} and integration = ${r.integration}`;
  }
}

/**
 * Phase 7: a run that waited for its sandbox starts again with the batch
 * its first attempt froze. Its `batch` reads stay (only `read` rows are
 * deleted), so the batch is rebuilt from them. Undefined when the run has
 * none (a first attempt).
 */
export async function frozenBatch(
  q: Q,
  runId: string,
  o: { lateMinutes: number },
): Promise<GivenBatch[] | undefined> {
  const reads = await q<
    {
      integration: string;
      event_seqs: (string | number)[];
      window_from: string;
      window_to: string;
      left_out: number;
    }[]
  >`
    select integration, event_seqs, window_from, window_to, left_out from run_reads
    where run_id = ${runId} and source = 'batch' order by id`;
  if (reads.length === 0) return undefined;
  const out: GivenBatch[] = [];
  for (const r of reads) {
    const messages = await loadMessages(q, r.event_seqs.map(Number));
    out.push({
      integration: r.integration,
      messages,
      windowFrom: isoOrNull(r.window_from) as string,
      windowTo: isoOrNull(r.window_to) as string,
      leftOut: r.left_out,
      late: messages.filter((x) => isLate(x, o.lateMinutes)).length,
    });
  }
  return out;
}
