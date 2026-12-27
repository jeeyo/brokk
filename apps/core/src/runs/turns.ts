// Writing conversation turns. The conversation row is locked first, so two
// writers cannot take the same `seq`.

import { now } from "../clock.js";
import type { TurnRole } from "../services.js";
import { iso, type Q } from "./sql.js";

/** The `mark` turn of an owner run the owner stopped. */
export const STOPPED_LINE = "You stopped this answer.";

export interface NewTurn {
  role: TurnRole;
  text?: string | null;
  requestId?: string | null;
  runId?: string | null;
  /** Phase 6: the view of a `view` turn. */
  viewId?: string | null;
  /** Phase 9: the feed post or alert a timer or trigger run's `bot` turn shows. */
  feedPostId?: string | null;
  alertId?: string | null;
}

/** Adds a turn and returns its id and seq; undefined when the conversation is gone. */
export async function addTurn(
  q: Q,
  conversationId: string,
  turn: NewTurn,
): Promise<{ id: string; seq: number } | undefined> {
  const at = iso(now());
  const locked = await q<{ id: string }[]>`
    update conversations set last_turn_at = ${at}::timestamptz
    where id = ${conversationId} returning id`;
  if (locked.length === 0) return undefined;
  const rows = await q<{ id: string; seq: number }[]>`
    insert into conversation_turns (conversation_id, seq, role, text, request_id, run_id, view_id,
      feed_post_id, alert_id, created_at)
    select ${conversationId}, coalesce(max(seq), 0) + 1, ${turn.role}, ${turn.text ?? null},
           ${turn.requestId ?? null}, ${turn.runId ?? null}, ${turn.viewId ?? null},
           ${turn.feedPostId ?? null}, ${turn.alertId ?? null}, ${at}::timestamptz
    from conversation_turns where conversation_id = ${conversationId}
    returning id, seq`;
  return rows[0];
}

/**
 * Adds an owner run's reply. Its cards and views got their turns while it
 * ran, but the reply is stored when the run ends. It always goes in before
 * the run's first card, also when the model wrote it after making the card:
 * the owner reads what is asked, then answers it. A view stays above a reply
 * about it: the reply goes before a view only when the view was made after it
 * (`madeAfter`, the ids). What the reply goes before moves down by one.
 *
 * `answeredSeq` is the last owner turn the run was given: the reply goes
 * after it, also when a card was made before it, and before any owner turn
 * that came too late for this run.
 */
export async function addReplyTurn(
  q: Q,
  conversationId: string,
  turn: { text: string; runId: string },
  madeAfter: readonly string[],
  answeredSeq = 0,
): Promise<{ id: string; seq: number } | undefined> {
  const added = await addTurn(q, conversationId, { role: "bot", ...turn });
  if (!added) return undefined;
  // addTurn locked the conversation, so no other turn comes in meanwhile.
  const first = (
    await q<{ seq: number }[]>`
      select seq from conversation_turns
      where conversation_id = ${conversationId} and seq > ${answeredSeq}
        and ((${answeredSeq} > 0 and role = 'owner')
          or (run_id = ${turn.runId} and (role = 'card'
            or (role = 'view' and view_id = any(${madeAfter as string[]}::uuid[])))))
      order by seq limit 1`
  )[0];
  if (!first) return added;
  // Through negative numbers: `seq` is unique at every step.
  await q`
    update conversation_turns set seq = -(seq + 1)
    where conversation_id = ${conversationId} and seq >= ${first.seq}`;
  await q`
    update conversation_turns set seq = -seq
    where conversation_id = ${conversationId} and seq < 0 and id <> ${added.id}`;
  await q`
    update conversation_turns set seq = ${first.seq},
      created_at = (select created_at from conversation_turns
        where conversation_id = ${conversationId} and seq = ${first.seq + 1})
    where id = ${added.id}`;
  return { id: added.id, seq: first.seq };
}

/**
 * Phase 9: a timer, trigger or handed-task run's feed post or alert, as a
 * `bot` turn in the bot's one conversation.
 */
export async function addPostTurn(
  q: Q,
  botId: string,
  turn: {
    text: string;
    runId: string | null;
    feedPostId?: string;
    alertId?: string;
  },
): Promise<void> {
  const conv = await q<
    { id: string }[]
  >`select id from conversations where bot_id = ${botId}`;
  if (!conv[0]) return;
  await addTurn(q, conv[0].id, { role: "bot", ...turn });
}
