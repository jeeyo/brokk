// Card data for a calendar proposal or a LINE message (Phase 5 addendum, "The approval card").
// Drawn by server code from the stored proposal with a fixed layout: the
// model's text appears only inside the rows and the quoted source, and the
// web UI shows every value as plain text.

import { LINE_INTEGRATION, SEND_MESSAGE } from "@brokk/integration-api";
import { RUNS_DEFAULTS } from "../config.js";
import { stampView } from "../outputs/coverage-stamp.js";
import type { CardView, Coverage, RequestFailure } from "../services.js";
import type { NamedMention } from "../tools/line-mentions.js";
import { toCard, type CardContext, type RequestRow } from "./confirm-card.js";
import { dateLine, dateValueOf, whenText, type Reference } from "./dates.js";
import type {
  ApprovalCardView,
  ProposalAction,
  ProposalSource,
} from "./proposal-types.js";

export const PROPOSAL_ACTION_LIST: readonly ProposalAction[] = [
  "create_event",
  "change_event",
  "delete_event",
  "create_task",
  "change_task",
  "delete_task",
];

export const HEADINGS: Record<ProposalAction, string> = {
  create_event: "New event",
  change_event: "Change event",
  delete_event: "Delete event",
  create_task: "New task",
  change_task: "Change task",
  delete_task: "Delete task",
};

export function isProposalAction(v: unknown): v is ProposalAction {
  return (
    typeof v === "string" &&
    (PROPOSAL_ACTION_LIST as readonly string[]).includes(v)
  );
}

export function itemKindOf(action: ProposalAction): "event" | "task" {
  return action.endsWith("_event") ? "event" : "task";
}

export function verbOf(action: ProposalAction): "create" | "change" | "delete" {
  return action.split("_")[0] as "create" | "change" | "delete";
}

/** "owner/brokk-events" -> "brokk events": the display name brokk-caldav gives its collections. */
export function collectionName(id: string): string {
  const last = id.split("/").filter(Boolean).pop() ?? id;
  return last.replaceAll("-", " ");
}

/** The fixed sentence for a failed proposal (FAILURE_TEXT's, worded for the calendar). */
export const PROPOSAL_FAILURE_TEXT: Record<RequestFailure, string> = {
  changed_since:
    "The item changed after this was proposed; ask for a new proposal. Nothing was written.",
  target_missing:
    "The item no longer exists on the calendar server. Nothing was written.",
  invalid_now:
    "The calendar server refused these values now. Nothing was written.",
  internal: "Something went wrong. Nothing was written; you can retry.",
  unavailable:
    "The calendar server could not be reached after three attempts. You can retry.",
  interrupted:
    "brokk restarted while this was being carried out. You can retry.",
  // Not a proposal's failure (Phase 9, trigger cards); listed for the type.
  needs_access: "Something went wrong. Nothing was written; you can retry.",
  not_allowed: "Something went wrong. Nothing was written; you can retry.",
  unconfirmed: "brokk could not tell whether this was written.",
  refused: "The calendar server refused this. Nothing was written.",
  plain_only: "The calendar server refused this. Nothing was written.",
};

/**
 * The same for a LINE message. Retry is always safe: brokk-line sends one
 * proposal at most once.
 */
const NOT_SENT = "Something went wrong. Nothing was sent; you can retry.";
const MAYBE_SENT =
  "This message may or may not have been sent. Check the chat in LINE. Retry never sends it twice.";
export const LINE_FAILURE_TEXT: Record<RequestFailure, string> = {
  changed_since: NOT_SENT,
  target_missing: NOT_SENT,
  invalid_now: "This message can no longer be sent. Nothing was sent.",
  internal: NOT_SENT,
  unavailable: `LINE did not confirm this after three attempts. ${MAYBE_SENT}`,
  interrupted: `brokk restarted while this was being sent. ${MAYBE_SENT}`,
  needs_access: NOT_SENT,
  not_allowed:
    "You no longer let this bot send to this chat. Nothing was sent.",
  unconfirmed: MAYBE_SENT,
  refused: "LINE did not accept this message. Nothing was sent.",
  plain_only:
    "This chat does not take end-to-end encrypted messages. Nothing was sent. To send without encryption, allow it for this chat on the bot's About page, then retry.",
};

const EMPTY_STAMP: Coverage = {
  version: 1,
  builtAt: new Date(0).toISOString(),
  nothing: true,
  lines: [],
};

type Row = ApprovalCardView["rows"][number];
type Values = Readonly<Record<string, unknown>>;

function str(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v);
}

/** The values a card row shows, for one side (old or new). */
function rowValues(
  itemKind: "event" | "task",
  v: Values,
  tz: string,
): Record<string, string | null> {
  const when = (() => {
    const d = dateValueOf(itemKind, v);
    return d ? whenText(d, tz) : null;
  })();
  const collection =
    typeof v["collection"] === "string"
      ? collectionName(v["collection"])
      : null;
  if (itemKind === "event") {
    return {
      Title: str(v["title"]),
      When: when,
      Location: str(v["location"]),
      Notes: str(v["notes"]),
      Calendar: collection,
    };
  }
  return {
    Title: str(v["title"]),
    Due: when,
    Notes: str(v["notes"]),
    Done: str(v["completed"] ?? false),
    "Task list": collection,
  };
}

export const EVENT_LABELS = ["Title", "When", "Location", "Notes", "Calendar"];
export const TASK_LABELS = ["Title", "Due", "Notes", "Done", "Task list"];

/**
 * The proposed fields laid over the item as it was. For a change, `after`
 * holds only the changed fields; switching an event between all day and
 * timed drops the other kind's date fields.
 */
export function mergedValues(
  before: Values | null,
  after: Values | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(before ?? {}) };
  const a = after ?? {};
  if (a["allDay"] === true) {
    delete out["start"];
    delete out["end"];
  } else if (a["allDay"] === false) {
    delete out["startDate"];
    delete out["endDate"];
  }
  if ("due" in a) delete out["dueDate"];
  if ("dueDate" in a) delete out["due"];
  for (const [k, v] of Object.entries(a)) out[k] = v;
  return out;
}

export function approvalRows(
  action: ProposalAction,
  before: Values | null,
  after: Values | null,
  tz: string,
): Row[] {
  const kind = itemKindOf(action);
  const verb = verbOf(action);
  const oldV =
    verb === "create" || !before ? null : rowValues(kind, before, tz);
  const newV =
    verb === "delete"
      ? null
      : rowValues(
          kind,
          verb === "change" ? mergedValues(before, after) : (after ?? {}),
          tz,
        );
  const labels = kind === "event" ? EVENT_LABELS : TASK_LABELS;
  return labels.map((label) => ({
    label,
    old: oldV ? (oldV[label] ?? null) : null,
    new: newV ? (newV[label] ?? null) : null,
  }));
}

export function isSource(v: unknown): v is ProposalSource {
  if (!v || typeof v !== "object") return false;
  const k = (v as { kind?: unknown }).kind;
  return k === "messages" || k === "owner_turn" || k === "handed_task";
}

/** What the relative line counts from. */
export function referenceOf(
  source: ProposalSource,
  createdAt: string,
): Reference {
  if (source.kind === "messages") {
    const times = source.messages
      .map((m) => m.sentAt)
      .filter((t) => !Number.isNaN(Date.parse(t)))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const newest = times[times.length - 1];
    return newest
      ? { kind: "message", at: newest }
      : { kind: "proposal", at: createdAt };
  }
  if (source.kind === "owner_turn") return { kind: "owner", at: source.at };
  return { kind: "proposal", at: createdAt };
}

export interface ApprovalContext extends CardContext {
  /** For the stamp text; Phase 3's run message limit. */
  messageLimit?: number;
  /** `plainKey` of each bot and chat with unencrypted messages allowed. */
  plainChats?: ReadonlySet<string>;
}

export function approvalView(
  row: RequestRow,
  ctx: ApprovalContext,
): ApprovalCardView | null {
  if (!isProposalAction(row.action)) return null;
  const action = row.action;
  const kind = itemKindOf(action);
  const verb = verbOf(action);
  const tz = ctx.timeZone;
  const before = row.before;
  const after = row.after;
  const source: ProposalSource = isSource(row.source)
    ? row.source
    : { kind: "messages", messages: [] };
  const createdAt = new Date(row.created_at).toISOString();
  const shown =
    verb === "delete"
      ? (before ?? {})
      : verb === "change"
        ? mergedValues(before, after)
        : (after ?? {});
  const dv = dateValueOf(kind, shown);
  const collection =
    typeof shown["collection"] === "string"
      ? shown["collection"]
      : typeof before?.["collection"] === "string"
        ? before["collection"]
        : "";
  const result = row.result;
  const outcome = result?.["outcome"];
  const coverage = (row.coverage as Coverage | null | undefined) ?? EMPTY_STAMP;
  return {
    integration: "caldav",
    action,
    itemKind: kind,
    heading: HEADINGS[action],
    target: { collection, name: collection ? collectionName(collection) : "" },
    when: dv ? dateLine(dv, tz, referenceOf(source, createdAt)) : null,
    rows: approvalRows(action, before, after, tz),
    source,
    stamp: stampView(
      coverage,
      tz,
      ctx.messageLimit ?? RUNS_DEFAULTS.messageLimit,
    ),
    attempts: row.attempts,
    result:
      row.state === "done" &&
      (outcome === "done" || outcome === "already_applied")
        ? { itemRef: String(result?.["itemRef"] ?? ""), outcome }
        : null,
  };
}

/** A bot and a chat it may send unencrypted messages to, in `plainChats`. */
export const plainKey = (botId: string, chatId: string) => `${botId} ${chatId}`;

/** A LINE message's card: the chat and the whole text, as it will be sent. */
function messageView(row: RequestRow, ctx: ApprovalContext): ApprovalCardView {
  const chatId = str(row.after?.["chatId"]) ?? "";
  const kind = row.after?.["chatKind"] === "group" ? "group" : "direct chat";
  const chat = `${ctx.chatNames[chatId] ?? chatId} (${kind})`;
  const mentions = row.after?.["mentions"];
  const mentioned = Array.isArray(mentions)
    ? [...new Set((mentions as NamedMention[]).map((m) => m.name))].join(", ")
    : "";
  const outcome = row.result?.["outcome"];
  return {
    integration: "line",
    action: SEND_MESSAGE,
    itemKind: "message",
    heading: "Send LINE message",
    target: { collection: chatId, name: chat },
    when: null,
    rows: [
      { label: "Message", old: null, new: str(row.after?.["text"]) },
      ...(mentioned ? [{ label: "Mentions", old: null, new: mentioned }] : []),
    ],
    source: isSource(row.source)
      ? row.source
      : { kind: "messages", messages: [] },
    stamp: stampView(
      (row.coverage as Coverage | null | undefined) ?? EMPTY_STAMP,
      ctx.timeZone,
      ctx.messageLimit ?? RUNS_DEFAULTS.messageLimit,
    ),
    attempts: row.attempts,
    result:
      row.state === "done" &&
      (outcome === "done" || outcome === "already_applied")
        ? {
            itemRef: String(row.result?.["messageId"] ?? ""),
            outcome,
            plain: row.result?.["encrypted"] === false,
          }
        : null,
    allowPlain: ctx.plainChats?.has(plainKey(row.bot_id, chatId)) ?? false,
  };
}

export function toApprovalCard(
  row: RequestRow,
  botName: string,
  ctx: ApprovalContext,
): CardView {
  const base = toCard(row, botName, ctx);
  const isMessage = row.subject === LINE_INTEGRATION;
  const approval = isMessage ? messageView(row, ctx) : approvalView(row, ctx);
  if (!approval) return { ...base, approval: null };
  return {
    ...base,
    heading: approval.heading,
    rows: approval.rows,
    failureText: row.failure
      ? (isMessage ? LINE_FAILURE_TEXT : PROPOSAL_FAILURE_TEXT)[row.failure]
      : null,
    approval,
  };
}
