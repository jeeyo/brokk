// Handing a watch's items to a run (Phase 13), and taking them back when the
// run failed.

import type { WatchOutcome, WatchSource } from "@brokk/db";
import { isLate, writeRead } from "../tools/integration-read.js";
import { loadMessages, type GivenBatch } from "../runs/batch.js";
import { num, type Q } from "../runs/sql.js";

/** The most items one run is given; the rest wait for the next. */
export const HANDOVER_MAX = 100;

export interface GivenReading {
  /** What alert_raise takes as its source. */
  id: string;
  watch: string;
  integration: string;
  read: string;
  outcome: WatchOutcome;
  probability: number | null;
  content: unknown;
}

export interface GivenMatch {
  /** The message's id. */
  id: string;
  watch: string;
  outcome: WatchOutcome;
  probability: number | null;
  /** Timer runs, whose own batch may not hold it. */
  message?: { chat: string; from: string; sentAt: string; text: string | null };
}

/** What a watch, or a timer run's unsure items, gave the run. */
export interface GivenWatch {
  /** Watch run only: the kinds of item it looks for. */
  choices: string[];
  /** Which of the batches' messages matched, and how surely. */
  matches: GivenMatch[];
  readings: GivenReading[];
}

export const READING_ID_PREFIX = "reading-";

interface ItemRow {
  id: string;
  event_seq: string | null;
  content: unknown;
  outcome: WatchOutcome;
  probability: number | null;
  label: string;
  source: WatchSource;
}

/** Gives the run the waiting items. A run that starts again gets the same ones. */
async function claim(
  q: Q,
  run: { id: string; bot_id: string; watch_id: string | null },
): Promise<ItemRow[]> {
  await q`
    update watch_items set pending = false, run_id = ${run.id}
    where id in (
      select i.id from watch_items i join watches w on w.id = i.watch_id
      where i.pending and w.bot_id = ${run.bot_id}
        and exists (
          select 1 from bot_integration_grants g
          where g.bot_id = w.bot_id and g.integration = w.source ->> 'integration'
            and case w.source ->> 'kind' when 'events' then 'events' else 'read' end = any(g.capabilities))
        and ${
          run.watch_id
            ? q`w.id = ${run.watch_id}`
            : q`i.outcome = 'unsure' and w.enabled`
        }
      order by (i.outcome = 'yes') desc, i.judged_at desc limit ${HANDOVER_MAX})`;
  return q<ItemRow[]>`
    select i.id, i.event_seq, i.content, i.outcome, i.probability, w.label, w.source
    from watch_items i join watches w on w.id = i.watch_id
    where i.run_id = ${run.id} order by i.judged_at, i.id`;
}

/** A watch run's batch and readings, or a timer run's unsure items (its messages are in its own batch). */
export async function handOver(
  q: Q,
  run: {
    id: string;
    bot_id: string;
    watch_id: string | null;
    sandbox_waits: number;
  },
  o: { lateMinutes: number },
): Promise<{ given: GivenWatch | undefined; batches: GivenBatch[] }> {
  const items = await claim(q, run);
  const bySeq = new Map(
    items.flatMap((i) =>
      i.event_seq === null ? [] : [[num(i.event_seq), i] as const],
    ),
  );
  const messages = await loadMessages(q, [...bySeq.keys()]);
  const given: GivenWatch = {
    choices: [],
    matches: messages.flatMap((m) => {
      const i = bySeq.get(m.seq);
      return i
        ? [
            {
              id: m.id,
              watch: i.label,
              outcome: i.outcome,
              probability: i.probability,
              ...(run.watch_id
                ? {}
                : {
                    message: {
                      chat: m.chatName ?? m.chatId,
                      from: m.byBrokk
                        ? "brokk, for the owner"
                        : m.fromOwner
                          ? "the owner"
                          : (m.senderName ?? m.senderId),
                      sentAt: m.sentAt,
                      text: m.text,
                    },
                  }),
            },
          ]
        : [];
    }),
    readings: items.flatMap((i) =>
      i.source.kind === "read"
        ? [
            {
              id: `${READING_ID_PREFIX}${i.id}`,
              watch: i.label,
              integration: i.source.integration,
              read: i.source.read,
              outcome: i.outcome,
              probability: i.probability,
              content: i.content,
            },
          ]
        : [],
    ),
  };
  if (!run.watch_id)
    return { given: items.length ? given : undefined, batches: [] };

  const [w] = await q<
    { source: WatchSource; choices: string[] }[]
  >`select source, choices from watches where id = ${run.watch_id}`;
  if (!w) return { given, batches: [] };
  given.choices = w.choices;
  if (messages.length === 0) return { given, batches: [] };

  const times = messages.map((m) => new Date(m.sentAt).getTime());
  const batch: GivenBatch = {
    integration: w.source.integration,
    messages,
    windowFrom: new Date(Math.min(...times)).toISOString(),
    windowTo: new Date(Math.max(...times)).toISOString(),
    leftOut: 0,
    late: messages.filter((m) => isLate(m, o.lateMinutes)).length,
  };
  // A run that waited for its sandbox keeps the read of its first attempt.
  if (run.sandbox_waits === 0)
    await writeRead(q, {
      runId: run.id,
      integration: batch.integration,
      source: "batch",
      readName: null,
      from: batch.windowFrom,
      to: batch.windowTo,
      messages: messages.map((m) => ({
        seq: m.seq,
        chatId: m.chatId,
        late: isLate(m, o.lateMinutes),
      })),
      leftOut: 0,
    });
  return { given, batches: [batch] };
}

/** A failed run's items wait again. */
export async function takeBack(q: Q, runId: string): Promise<void> {
  await q`
    update watch_items set pending = true, run_id = null
    where run_id = ${runId} and outcome in ('yes', 'unsure')`;
}

/** Those of `ids` that name a reading this run was given. */
export async function givenReadings(
  q: Q,
  runId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const rows = await q<{ id: string }[]>`
    select ${READING_ID_PREFIX}::text || i.id::text as id from watch_items i
    where i.run_id = ${runId} and i.event_seq is null`;
  const have = new Set(rows.map((r) => r.id));
  return new Set(ids.filter((id) => have.has(id)));
}
