// History given to an owner run's session (addendum, "History given to the
// session"): the latest checkpoint and the turns after it, imported through
// `experimental.session.import`; and the whole conversation as
// conversation.md in the session directory.

import { cardLine } from "../requests/confirm-card.js";
import { quotedTime } from "../schedules/time.js";
import type { TurnRole } from "../services.js";
import type { ImportTurn } from "../harness/client.js";
import { quoteText } from "./quote.js";
import { isoOrNull, type Q } from "./sql.js";

export interface TurnRow {
  id: string;
  seq: number;
  role: TurnRole;
  text: string | null;
  request_id: string | null;
  run_id: string | null;
  created_at: string;
  /** For view turns (Phase 6): the view and its title, while it exists. */
  view_id?: string | null;
  view_title?: string | null;
  /** Phase 9: a timer or trigger run's feed post or alert shown as this turn. */
  feed_post_id?: string | null;
  alert_id?: string | null;
  /** For card turns: the request's subject, action and state. */
  subject: string | null;
  action: string | null;
  state: string | null;
}

export interface CheckpointRow {
  id: string;
  through_seq: number;
  text: string;
  created_at: string;
}

export async function conversationTurns(
  q: Q,
  conversationId: string,
): Promise<TurnRow[]> {
  return q<TurnRow[]>`
    select t.id, t.seq, t.role, t.text, t.request_id, t.run_id, t.created_at,
           t.view_id, v.title as view_title, t.feed_post_id, t.alert_id,
           r.subject, r.action, r.state
    from conversation_turns t left join requests r on r.id = t.request_id
      left join views v on v.id = t.view_id
    where t.conversation_id = ${conversationId}
    order by t.seq`;
}

export async function latestCheckpoint(
  q: Q,
  conversationId: string,
): Promise<CheckpointRow | undefined> {
  const rows = await q<CheckpointRow[]>`
    select id, through_seq, text, created_at from conversation_checkpoints
    where conversation_id = ${conversationId}
    order by through_seq desc, created_at desc limit 1`;
  return rows[0];
}

/** The one-line form of a turn, as history text. */
export function turnText(t: TurnRow): string {
  switch (t.role) {
    case "card":
      return cardLine(
        t.request_id ?? "",
        t.subject ?? "",
        t.action ?? "",
        t.state ?? "",
      );
    case "note":
      return quoteText("handoff-result", t.text ?? "");
    case "mark":
      // Phase 9: brokk's own line (merged conversations, starting fresh).
      return `[brokk: ${t.text ?? ""}]`;
    case "bot":
      // Phase 9: what a timer or trigger run posted, marked as such.
      if (t.alert_id)
        return `[alert raised by a timer or trigger run]\n${t.text ?? ""}`;
      if (t.feed_post_id)
        return `[feed post by a timer, trigger or handed-task run]\n${t.text ?? ""}`;
      return t.text ?? "";
    case "view":
      // Phase 6: a view is given to the next session as one plain line.
      return t.view_id
        ? `[view ${t.view_id}: ${t.view_title ?? ""}]`
        : "[view deleted]";
    default:
      return t.text ?? "";
  }
}

/** Turns as imported messages: owner and note turns as user, bot and card turns as assistant. */
export function importTurns(turns: readonly TurnRow[]): ImportTurn[] {
  return turns.map((t) =>
    t.role === "owner" || t.role === "note" || t.role === "mark"
      ? { role: "user" as const, text: turnText(t) }
      : { role: "assistant" as const, text: turnText(t) },
  );
}

/** The summary message of an import: the checkpoint's text as quoted data. */
export function checkpointSummary(c: CheckpointRow): string {
  return `Summary of the earlier conversation (turns 1 to ${c.through_seq}), written by brokk:\n${quoteText(
    "conversation-checkpoint",
    c.text,
  )}`;
}

const SPEAKER: Record<TurnRole, string> = {
  owner: "Owner",
  bot: "Bot",
  card: "Card",
  note: "Hand-off result",
  view: "View",
  mark: "brokk",
};

/** conversation.md: every turn in full with its time and speaker. */
export function conversationMarkdown(
  title: string | null,
  turns: readonly TurnRow[],
  tz: string,
): string {
  const lines = [`# ${title ?? "Conversation"}`, ""];
  for (const t of turns) {
    lines.push(
      `## ${t.seq}. ${SPEAKER[t.role]}, ${quotedTime(new Date(isoOrNull(t.created_at) as string), tz)}`,
      "",
    );
    lines.push(turnText(t), "");
  }
  return lines.join("\n");
}

export interface OwnerHistory {
  checkpoint: CheckpointRow | undefined;
  /** Turns after the checkpoint and before the run's own turn. */
  earlier: TurnRow[];
  /** Every turn, for conversation.md. */
  all: TurnRow[];
  /** The run's own (new) owner turn. */
  current: TurnRow | undefined;
  /**
   * Owner turns written after it: while the run was queued, or during an
   * attempt that was set aside to wait for its sandbox.
   */
  added: TurnRow[];
}

export async function ownerHistory(
  q: Q,
  conversationId: string,
  turnId: string | null,
): Promise<OwnerHistory> {
  const all = await conversationTurns(q, conversationId);
  const checkpoint = await latestCheckpoint(q, conversationId);
  const current = all.find((t) => t.id === turnId);
  const upTo = current ? current.seq : Number.POSITIVE_INFINITY;
  const from = checkpoint ? checkpoint.through_seq : 0;
  return {
    checkpoint,
    earlier: all.filter((t) => t.seq > from && t.seq < upTo),
    all,
    current,
    added: current
      ? all.filter((t) => t.role === "owner" && t.seq > current.seq)
      : [],
  };
}
