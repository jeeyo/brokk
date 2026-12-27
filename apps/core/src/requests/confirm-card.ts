// Card data for a confirmation request (addendum, "Confirmation card flow").
// The web UI draws ConfirmCard.tsx from this with a fixed layout; the model's
// text appears only inside the rows, as plain text.

import { isoOrNull } from "../runs/sql.js";
import { filterText } from "../schedules/filter.js";
import { scheduleText } from "../schedules/schedule.js";
import type { WatchSource } from "@brokk/db";
import { sourceText, timingText } from "../watches/source.js";
import { integrationTitle } from "../watches/store.js";
import type {
  CardView,
  RequestFailure,
  RequestKind,
  RequestState,
  TimerSchedule,
  TriggerFilter,
} from "../services.js";

export interface RequestRow {
  id: string;
  kind: RequestKind;
  subject: string;
  action: string;
  bot_id: string;
  run_id: string | null;
  conversation_id: string | null;
  relay_conversation_id: string | null;
  target_id: string | null;
  target_version: Date | string | null;
  state: RequestState;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  failure: RequestFailure | null;
  // Phase 5 columns (present on every row read with `select *`).
  source?: unknown;
  coverage?: unknown;
  item_id?: string | null;
  item_version?: string | null;
  next_attempt_at?: Date | string | null;
  executing_since?: Date | string | null;
  attempts: number;
  expires_at: Date | string;
  answered_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export const FAILURE_TEXT: Record<RequestFailure, string> = {
  changed_since: "It was changed after this card was made. Nothing was done.",
  target_missing: "What this card changes no longer exists. Nothing was done.",
  invalid_now: "This change is no longer valid. Nothing was done.",
  internal: "Something went wrong. Nothing was done; you can retry.",
  unavailable:
    "The calendar server could not be reached after three attempts. You can retry.",
  interrupted:
    "brokk restarted while this was being carried out. You can retry.",
  needs_access:
    "The bot does not get this integration's new messages yet. Confirm its access card first, then retry.",
  // A LINE message's failures (approval-card.ts words them); for the type.
  not_allowed: "The bot may not do this any more. Nothing was done.",
  unconfirmed: "brokk could not tell whether this was done.",
  refused: "This was refused. Nothing was done.",
  plain_only: "This was refused. Nothing was done.",
};

const VERB: Record<string, string> = {
  create: "Create",
  edit: "Change",
  delete: "Delete",
  change: "Change",
};

const SHARED_PAGE_HEADING: Record<string, string> = {
  create: "Create shared page",
  edit: "Change shared page",
  delete: "Delete shared page",
};

/** Said after a shared-page heading when the conversation had read chat messages. */
export const READ_CHAT_NOTE =
  " (asked in a conversation that read chat messages)";

export function heading(
  subject: string,
  action: string,
  readChat = false,
): string {
  if (subject === "handoff") return "Hand off a task";
  if (subject === "setting") return "Change setting";
  // Phase 9: a bot's own setup.
  if (subject === "instructions") return "Change instructions";
  if (subject === "name") return "Rename bot";
  if (subject === "grant") return "Change integration access";
  if (subject === "shared_page")
    return `${SHARED_PAGE_HEADING[action] ?? "Change shared page"}${readChat ? READ_CHAT_NOTE : ""}`;
  return `${VERB[action] ?? "Change"} ${subject}`;
}

/** Link titles of a stored shared-page request, as one line. */
function linkList(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  const titles = v.flatMap((l: unknown) =>
    l &&
    typeof l === "object" &&
    typeof (l as { title?: unknown }).title === "string"
      ? [(l as { title: string }).title]
      : [],
  );
  return titles.length ? titles.join(", ") : "(none)";
}

const SETTING_LABEL: Record<string, string> = {
  targetCalendar: "Target calendar",
  targetTaskList: "Target task list",
};

type Row = CardView["rows"][number];

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v);
}

function seconds(v: unknown): string | null {
  if (typeof v !== "number") return null;
  if (v === 0) return "None (each message at once)";
  if (v % 60 === 0) return `${v / 60} minute${v === 60 ? "" : "s"}`;
  return `${v} seconds`;
}

const INTEGRATION_LABEL: Record<string, string> = {
  line: "LINE",
  caldav: "Calendar (CalDAV)",
};

function integrationName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  return INTEGRATION_LABEL[v] ?? v;
}

const CAPABILITY_TEXT: Record<string, string> = {
  read: "read its data when needed",
  events: "get its new messages in timer and trigger runs",
  action: "propose changes for you to approve",
};

/** Phase 9: a grant's capabilities in words, or "No access". */
export function accessText(v: unknown): string | null {
  if (!Array.isArray(v)) return null;
  if (v.length === 0) return "No access";
  const words = [...v]
    .map(String)
    .sort()
    .map((c) => CAPABILITY_TEXT[c] ?? c);
  const text = words.join("; ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const SENSITIVITY_TEXT: Record<string, string> = {
  high: "also when it is only fairly sure",
  normal: "when it is sure",
  low: "only when it is very sure",
};

/** Phase 13: "When it is sure; at most 6 times a day". */
function wakeText(v: Record<string, unknown>): string {
  const max = Number(v["maxWakesPerDay"]);
  const when = SENSITIVITY_TEXT[String(v["sensitivity"])] ?? "";
  return `${when.charAt(0).toUpperCase()}${when.slice(1)}; at most ${
    max === 1 ? "once" : `${max} times`
  } a day`;
}

export interface CardContext {
  timeZone: string;
  /** Latest stored chat names, by chat id, for trigger filters. */
  chatNames: Record<string, string | null>;
}

export function cardRows(
  subject: string,
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  ctx: CardContext,
): Row[] {
  const merged = after === null ? null : { ...(before ?? {}), ...after };
  const field = (
    label: string,
    read: (v: Record<string, unknown>) => string | null,
  ): Row => ({
    label,
    old: before === null ? null : read(before),
    new: merged === null ? null : read(merged),
  });
  switch (subject) {
    case "timer":
      return [
        field("Label", (v) => str(v["label"])),
        field("Schedule", (v) =>
          v["schedule"]
            ? scheduleText(v["schedule"] as TimerSchedule, ctx.timeZone)
            : null,
        ),
        field("Instruction", (v) => str(v["instruction"])),
        field("Enabled", (v) => str(v["enabled"] ?? true)),
      ];
    case "trigger":
      return [
        field("Label", (v) => str(v["label"])),
        field("Integration", (v) => integrationName(v["integration"])),
        field("Chats", (v) =>
          v["filter"]
            ? filterText(v["filter"] as TriggerFilter, ctx.chatNames)
            : null,
        ),
        field("Instruction", (v) => str(v["instruction"])),
        field("Collection period", (v) => seconds(v["collectSeconds"])),
        field("Enabled", (v) => str(v["enabled"] ?? true)),
      ];
    case "watch":
      return [
        field("Label", (v) => str(v["label"])),
        field("Watches", (v) => {
          const s = v["source"] as WatchSource | undefined;
          return s
            ? sourceText(s, integrationTitle(s.integration), ctx.chatNames)
            : null;
        }),
        field("Looks for", (v) =>
          Array.isArray(v["choices"]) ? v["choices"].join("\n") : null,
        ),
        field("Other names for you", (v) =>
          Array.isArray(v["ownerNames"]) && v["ownerNames"].length > 0
            ? v["ownerNames"].join(", ")
            : null,
        ),
        field("Starts the bot", (v) => wakeText(v)),
        field("Then", (v) => str(v["instruction"])),
        field("Checks", (v) =>
          typeof v["everyMinutes"] === "number"
            ? timingText(
                v["everyMinutes"],
                (v["hours"] as { from: string; to: string } | null) ?? null,
              )
            : null,
        ),
        field("Enabled", (v) => str(v["enabled"] ?? true)),
      ];
    case "setting":
      return [
        field(
          "Setting",
          (v) => SETTING_LABEL[String(v["name"])] ?? str(v["name"]),
        ),
        field("Value", (v) => str(v["value"]) ?? "(none)"),
      ];
    case "instructions":
      return [field("Instructions", (v) => str(v["instructions"]) ?? "(none)")];
    case "name":
      return [field("Name", (v) => str(v["name"]))];
    case "grant":
      return [
        field("Integration", (v) => integrationName(v["integration"])),
        field("Access", (v) => accessText(v["capabilities"])),
      ];
    case "handoff":
      return [
        field("Receiving bot", (v) => str(v["toBotName"])),
        field("Task", (v) => str(v["task"])),
      ];
    case "shared_page":
      return [
        field("Title", (v) => str(v["title"])),
        field("Text", (v) => str(v["text"])),
        field("Links", (v) => linkList(v["links"])),
        field("Writer bot", (v) => str(v["writerName"])),
      ];
    default:
      return [];
  }
}

/** Chat ids named in a request's filters, for the chat-name lookup. */
export function chatIdsOf(row: Pick<RequestRow, "before" | "after">): string[] {
  const ids = new Set<string>();
  for (const v of [row.before, row.after]) {
    const f = (v?.["filter"] ??
      (v?.["source"] as { filter?: unknown } | undefined)?.filter) as
      TriggerFilter | undefined;
    // A LINE message's chat.
    if (typeof v?.["chatId"] === "string") ids.add(v["chatId"]);
    for (const id of [...(f?.chatIds ?? []), ...(f?.excludeChatIds ?? [])])
      ids.add(id);
  }
  return [...ids];
}

export function toCard(
  row: RequestRow,
  botName: string,
  ctx: CardContext,
): CardView {
  return {
    requestId: row.id,
    kind: row.kind,
    subject: row.subject,
    action: row.action,
    state: row.state,
    bot: { id: row.bot_id, name: botName },
    heading: heading(
      row.subject,
      row.action,
      (row.after ?? row.before)?.["runReadChat"] === true,
    ),
    rows: cardRows(
      row.subject,
      row.before,
      row.action === "delete" ? null : row.after,
      ctx,
    ),
    expiresAt: isoOrNull(row.expires_at) as string,
    createdAt: isoOrNull(row.created_at) as string,
    answeredAt: isoOrNull(row.answered_at),
    failure: row.failure,
    failureText: row.failure ? FAILURE_TEXT[row.failure] : null,
    runId: row.run_id,
    approval: null,
  };
}

/** The one-line form of a card, for conversation history and conversation.md. */
export function cardLine(
  requestId: string,
  subject: string,
  action: string,
  state: string,
): string {
  return `[card ${requestId}: ${subject} ${action}, state ${state}]`;
}
