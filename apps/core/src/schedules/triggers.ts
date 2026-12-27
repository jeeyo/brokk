// Trigger collection (addendum, "Collection"). Polls every 5 seconds.
//
// A matching event joins the trigger's batch that is `collecting` or
// `queued`; with neither, it opens a new `collecting` batch that closes
// `collect_seconds` later. A closed batch becomes `queued` with a trigger run.
// When that run starts (runs/batch.ts) the batch becomes `started` and takes
// no more events.
//
// The collection period is counted from when the scan sees the first event
// (at most one poll after its `stored_at`), on brokk-core's clock.

import { triggersOn } from "./store.js";
import { now } from "../clock.js";
import type { RunsContext } from "../runs/context.js";
import { insertRun } from "../runs/queue.js";
import { iso, num } from "../runs/sql.js";
import { matchesFilter } from "./filter.js";
import type { TriggerRow } from "./store.js";

export const TRIGGER_TICK_MS = 5_000;
const SCAN_BATCH = 1000;

interface EventRow {
  seq: string;
  chat_id: string;
  chat_kind: string;
  from_owner: boolean;
  mentions_owner: boolean;
  kind: string;
  edit_of: string | null;
}

export interface TriggerTickResult {
  matched: number;
  queued: string[];
}

export async function triggerTick(
  ctx: Pick<RunsContext, "sql" | "config">,
): Promise<TriggerTickResult> {
  const out: TriggerTickResult = { matched: 0, queued: [] };
  const triggers = await ctx.sql<TriggerRow[]>`
    select * from triggers where enabled and paused_at is null order by created_at`;
  for (const t of triggers) {
    // LINE triggers stay off unless brokk-line is always connected.
    if (!triggersOn(t.integration)) continue;
    await ctx.sql.begin(async (tx) => {
      const locked = await tx<
        TriggerRow[]
      >`select * from triggers where id = ${t.id} for update`;
      const cur = locked[0];
      if (!cur || !cur.enabled || cur.paused_at !== null) return;
      // Phase 11: only events of the trigger's bot's user's account.
      const events = await tx<EventRow[]>`
        select seq, chat_id, chat_kind, from_owner, mentions_owner, kind, edit_of from events
        where integration = ${cur.integration} and seq > ${num(cur.scan_seq)}
          and account = (select user_id from bots where id = ${cur.bot_id})
        order by seq limit ${SCAN_BATCH}`;
      if (events.length === 0) return;
      const matching = events.filter((e) =>
        matchesFilter(cur.filter, {
          chatId: e.chat_id,
          chatKind: e.chat_kind,
          fromOwner: e.from_owner,
          mentionsOwner: e.mentions_owner,
          kind: e.kind,
          editOf: e.edit_of,
        }),
      );
      if (matching.length > 0) {
        const open = await tx<{ id: string }[]>`
          select id from batches where trigger_id = ${cur.id} and status in ('collecting', 'queued')
          order by opened_at limit 1 for update`;
        let batchId = open[0]?.id;
        if (!batchId) {
          const at = now();
          const b = await tx<{ id: string }[]>`
            insert into batches (trigger_id, integration, status, opened_at, closes_at)
            values (${cur.id}, ${cur.integration}, 'collecting', ${iso(at)}::timestamptz,
              ${iso(new Date(at.getTime() + cur.collect_seconds * 1000))}::timestamptz)
            returning id`;
          batchId = (b[0] as { id: string }).id;
        }
        const seqs = matching.map((e) => num(e.seq));
        await tx`
          insert into batch_events (batch_id, event_seq)
          select ${batchId}, s from unnest(${seqs}::bigint[]) s
          on conflict do nothing`;
        out.matched += matching.length;
      }
      const top = num((events[events.length - 1] as EventRow).seq);
      await tx`update triggers set scan_seq = ${top} where id = ${cur.id}`;
    });
  }
  out.queued.push(...(await closeBatches(ctx)));
  return out;
}

/** Batches whose collection period has passed become `queued`, each with a trigger run. */
export async function closeBatches(
  ctx: Pick<RunsContext, "sql">,
): Promise<string[]> {
  const queued: string[] = [];
  const at = iso(now());
  await ctx.sql.begin(async (tx) => {
    const due = await tx<{ id: string; trigger_id: string }[]>`
      update batches set status = 'queued'
      where status = 'collecting' and trigger_id is not null and closes_at <= ${at}::timestamptz
      returning id, trigger_id`;
    for (const b of due) {
      const t = await tx<{ bot_id: string; instruction: string }[]>`
        select bot_id, instruction from triggers where id = ${b.trigger_id}`;
      if (!t[0]) continue;
      queued.push(
        await insertRun(tx, {
          botId: t[0].bot_id,
          origin: "trigger",
          triggerId: b.trigger_id,
          batchId: b.id,
          instruction: t[0].instruction,
        }),
      );
    }
  });
  return queued;
}
