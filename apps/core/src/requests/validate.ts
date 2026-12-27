// Checks a calendar proposal before it is stored (Phase 5 addendum,
// "Validation"): the grant, no attendees, the action's declared fields,
// the event and task rules, the date range, the target collection, that a
// change or delete is aimed at an item a finished proposal created (read
// from the calendar server with its current values and version), and the
// basis. The first failure is the tool's answer.

import { botUserId } from "../memory/pages.js";
import {
  CALDAV_DECLARATION,
  CALDAV_INTEGRATION,
  IntegrationError,
  checkInput,
  isDate,
  isTimestamp,
  type CaldavCollection,
  type CaldavItem,
  type FieldSpecs,
  type GetItemResult,
  type ListCollectionsResult,
} from "@brokk/integration-api";
import { now } from "../clock.js";
import { caldavAccess, type CaldavAccess } from "../integrations/registry.js";
import type { RunsContext } from "../runs/context.js";
import { isUuid, type Q } from "../runs/sql.js";
import { ToolError, type ToolRun } from "../tools/types.js";
import { isProposalAction, itemKindOf, verbOf } from "./approval-card.js";
import type {
  ProposalAction,
  ProposalSource,
  ProposalSourceMessage,
} from "./proposal-types.js";

export const ATTENDEE_KEYS = [
  "attendee",
  "attendees",
  "organizer",
  "invitees",
  "guests",
];
export const MESSAGE_IDS_MAX = 20;
export const TIMED_EVENT_MAX_DAYS = 14;
const DAY_MS = 86_400_000;

/** The calendar server for this context and account: a test's own, else the registry's. */
export function caldavOf(
  ctx: object,
  account: string,
): CaldavAccess | undefined {
  return (ctx as { caldav?: CaldavAccess }).caldav ?? caldavAccess(account);
}

/** What the model may send as `fields` for each action: `itemId` in place of `itemRef` and `ifMatch`, `collection` optional on a create. */
export function modelFieldSpecs(action: ProposalAction): FieldSpecs {
  const declared = CALDAV_DECLARATION.actions.find((a) => a.name === action);
  const out: Record<string, FieldSpecs[string]> = {};
  for (const [k, spec] of Object.entries(declared?.input ?? {})) {
    if (k === "itemRef" || k === "ifMatch") continue;
    out[k] = k === "collection" ? { ...spec, required: false } : spec;
  }
  if (verbOf(action) !== "create")
    out["itemId"] = { type: "string", required: true, max: 36 };
  return out;
}

export interface ValidProposal {
  action: ProposalAction;
  /** The fields as stored in `after`: `collection` filled in for a create, no `itemId`. */
  after: Record<string, unknown>;
  /** The item's values when proposed (change, delete). */
  before: Record<string, unknown> | null;
  itemId: string | null;
  itemVersion: string | null;
  source: ProposalSource;
}

function unavailable(err: unknown): never {
  if (err instanceof ToolError) throw err;
  throw new ToolError("integration_unavailable");
}

/** Text trimmed of trailing spaces, an empty string equal to absent, times as instants. */
export function normalized(v: unknown): string | boolean | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return String(v);
  if (typeof v !== "string") return JSON.stringify(v);
  const t = v.replace(/\s+$/u, "");
  if (t === "") return null;
  if (isTimestamp(t)) return new Date(Date.parse(t)).toISOString();
  return t;
}

/** True when every proposed field equals the item's value. */
export function sameValues(
  fields: Readonly<Record<string, unknown>>,
  item: Readonly<Record<string, unknown>>,
): boolean {
  return Object.entries(fields).every(
    ([k, v]) => normalized(v) === normalized(item[k]),
  );
}

/** The item's values for `before` (no path or version: those are brokk's own records). */
export function itemValues(item: CaldavItem): Record<string, unknown> {
  const out: Record<string, unknown> = {
    collection: item.collection,
    title: item.title,
    notes: item.notes,
  };
  if (item.kind === "event") {
    out["allDay"] = item.allDay ?? false;
    out["start"] = item.start;
    out["end"] = item.end;
    out["startDate"] = item.startDate;
    out["endDate"] = item.endDate;
    out["location"] = item.location;
    out["recurring"] = item.recurring;
  } else {
    out["due"] = item.due;
    out["dueDate"] = item.dueDate;
    out["completed"] = item.completed ?? false;
  }
  return out;
}

/** Step 4: all day needs `startDate` and no `start`/`end`; timed needs both, end after start, at most 14 days; a task not both due forms. */
export function checkRules(
  kind: "event" | "task",
  f: Readonly<Record<string, unknown>>,
): void {
  const has = (k: string) => f[k] !== undefined && f[k] !== null && f[k] !== "";
  if (kind === "task") {
    if (has("due") && has("dueDate")) throw new ToolError("bad_input", "due");
    return;
  }
  if (f["allDay"] === true) {
    if (has("start")) throw new ToolError("bad_input", "start");
    if (has("end")) throw new ToolError("bad_input", "end");
    if (!has("startDate")) throw new ToolError("bad_input", "startDate");
    if (has("endDate") && String(f["endDate"]) < String(f["startDate"]))
      throw new ToolError("bad_input", "endDate");
    return;
  }
  if (f["allDay"] === false) {
    if (has("startDate")) throw new ToolError("bad_input", "startDate");
    if (has("endDate")) throw new ToolError("bad_input", "endDate");
    if (!has("start")) throw new ToolError("bad_input", "start");
    if (!has("end")) throw new ToolError("bad_input", "end");
  }
  if (has("start") && has("end")) {
    const s = Date.parse(String(f["start"]));
    const e = Date.parse(String(f["end"]));
    if (!(e > s)) throw new ToolError("bad_input", "end");
    if (e - s > TIMED_EVENT_MAX_DAYS * DAY_MS)
      throw new ToolError("bad_input", "end");
  }
}

/** Step 5: every date and time within the allowed range around now. */
export function checkRange(
  f: Readonly<Record<string, unknown>>,
  pastDays: number,
  futureDays: number,
  at: Date = now(),
): void {
  const earliest = at.getTime() - pastDays * DAY_MS;
  const latest = at.getTime() + futureDays * DAY_MS;
  for (const k of ["start", "end", "due"]) {
    const v = f[k];
    if (typeof v !== "string" || v === "") continue;
    const t = Date.parse(v);
    if (t < earliest || t > latest) throw new ToolError("date_out_of_range");
  }
  for (const k of ["startDate", "endDate", "dueDate"]) {
    const v = f[k];
    if (typeof v !== "string" || !isDate(v)) continue;
    // A day counts when any part of it is in range, whatever the zone.
    const t = Date.parse(`${v}T00:00:00Z`);
    if (t + DAY_MS < earliest || t - DAY_MS > latest)
      throw new ToolError("date_out_of_range");
  }
}

function kindMatches(c: CaldavCollection, kind: "event" | "task"): boolean {
  return (
    c.kind === "both" || c.kind === (kind === "event" ? "events" : "tasks")
  );
}

/** Step 6: the target collection of a create. */
export async function targetCollection(
  caldav: CaldavAccess,
  kind: "event" | "task",
  given: unknown,
  setting: unknown,
): Promise<string> {
  let list: CaldavCollection[];
  try {
    list = (await caldav.read<ListCollectionsResult>("list_collections", {}))
      .collections;
  } catch (err) {
    unavailable(err);
  }
  const writable = list.filter(
    (c) => c.brokk && c.writable && kindMatches(c, kind),
  );
  const wanted =
    typeof given === "string" && given !== ""
      ? given
      : typeof setting === "string" && setting !== ""
        ? setting
        : writable.length === 1
          ? writable[0]?.id
          : undefined;
  if (!wanted || !writable.some((c) => c.id === wanted))
    throw new ToolError("unknown_collection");
  return wanted;
}

/** The `setting_change` check: one of brokk's writable collections of the right kind. */
export async function checkTargetSetting(
  ctx: object,
  account: string,
  name: string,
  value: string | null,
): Promise<void> {
  if (value === null) return;
  const caldav = caldavOf(ctx, account);
  if (!caldav) throw new ToolError("unknown_collection");
  await targetCollection(
    caldav,
    name === "targetTaskList" ? "task" : "event",
    value,
    undefined,
  );
}

interface ItemRow {
  id: string;
  kind: string;
  item_ref: string;
  state: string;
  version: string | null;
}

async function relayConversation(
  q: Q,
  handoffRequestId: string | null,
): Promise<string | null> {
  if (!handoffRequestId) return null;
  const rows = await q<{ conversation_id: string | null }[]>`
    select conversation_id from requests where id = ${handoffRequestId}`;
  return rows[0]?.conversation_id ?? null;
}
export { relayConversation };

/** Distinct original-message seqs the run was given or fetched (as alert_raise checks). */
async function seenSeqs(q: Q, runId: string): Promise<number[]> {
  const rows = await q<{ s: string }[]>`
    select distinct s from run_reads r, unnest(r.event_seqs) s where r.run_id = ${runId}`;
  return rows.map((r) => Number(r.s));
}

/** Step 8: the basis, copied as the proposal's source. */
export async function sourceOf(
  q: Q,
  run: ToolRun,
  basis: unknown,
): Promise<ProposalSource> {
  if (basis === undefined || basis === null) throw new ToolError("no_source");
  if (typeof basis !== "object" || Array.isArray(basis))
    throw new ToolError("bad_input", "basis");
  const b = basis as Record<string, unknown>;
  for (const k of Object.keys(b))
    if (k !== "messageIds" && k !== "ownerRequest" && k !== "handedTask")
      throw new ToolError("bad_input", "basis");
  const ids = b["messageIds"];
  const owner = b["ownerRequest"];
  const handed = b["handedTask"];
  const given = [
    ids !== undefined && ids !== null,
    owner !== undefined && owner !== null && owner !== false,
    handed !== undefined && handed !== null && handed !== false,
  ].filter(Boolean).length;
  if (given === 0) throw new ToolError("no_source");
  if (given > 1) throw new ToolError("bad_input", "basis");

  if (ids !== undefined && ids !== null) {
    if (
      !Array.isArray(ids) ||
      ids.length > MESSAGE_IDS_MAX ||
      ids.some((i) => typeof i !== "string" || i.length === 0)
    )
      throw new ToolError("bad_input", "basis");
    if (ids.length === 0) throw new ToolError("no_source");
    const wanted = [...new Set(ids as string[])];
    const seen = await seenSeqs(q, run.runId);
    const rows = seen.length
      ? await q<
          {
            seq: string;
            external_id: string;
            chat_name: string | null;
            chat_kind: string;
            sender_name: string | null;
            from_owner: boolean;
            sent_at: string;
            body: string | null;
            by_brokk: boolean;
          }[]
        >`
          select seq, external_id, chat_name, chat_kind, sender_name, from_owner, sent_at, body,
            (integration = 'line' and exists (select 1 from line_sent_messages s
              where s.account = events.account and s.external_id = events.external_id)) as by_brokk
          from events
          where seq = any(${seen}::bigint[]) and external_id = any(${wanted}::text[])
          order by sent_at, seq`
      : [];
    const found = new Set(rows.map((r) => r.external_id));
    if (wanted.some((id) => !found.has(id)))
      throw new ToolError("unknown_source");
    const messages: ProposalSourceMessage[] = rows.map((r) => ({
      eventSeq: Number(r.seq),
      chatName: r.chat_name,
      chatKind: r.chat_kind,
      senderName: r.by_brokk ? "brokk" : r.sender_name,
      fromOwner: r.from_owner && !r.by_brokk,
      sentAt: new Date(r.sent_at).toISOString(),
      text: r.body,
    }));
    return { kind: "messages", messages };
  }
  if (owner !== undefined && owner !== null && owner !== false) {
    if (owner !== true || run.mode !== "owner")
      throw new ToolError("bad_input", "basis");
    const rows = await q<
      { id: string; text: string | null; created_at: string }[]
    >`
      select t.id, t.text, t.created_at from runs r
      join conversation_turns t on t.id = r.turn_id
      where r.id = ${run.runId}`;
    const turn = rows[0];
    if (!turn) throw new ToolError("no_source");
    return {
      kind: "owner_turn",
      turnId: turn.id,
      at: new Date(turn.created_at).toISOString(),
      text: turn.text ?? "",
    };
  }
  if (handed !== true || run.mode !== "handed_task" || !run.handoffRequestId)
    throw new ToolError("bad_input", "basis");
  const rows = await q<{ after: Record<string, unknown> | null }[]>`
    select after from requests where id = ${run.handoffRequestId}`;
  const task = rows[0]?.after?.["task"];
  return {
    kind: "handed_task",
    requestId: run.handoffRequestId,
    text: typeof task === "string" ? task : "",
  };
}

/**
 * Steps 1 to 9. Returns what is stored; throws the first failure as a
 * ToolError.
 */
export async function validateProposal(
  args: Readonly<Record<string, unknown>>,
  call: { run: ToolRun; ctx: RunsContext; q: Q },
): Promise<ValidProposal> {
  const { run, ctx, q } = call;
  for (const k of Object.keys(args))
    if (!["integration", "action", "fields", "basis"].includes(k))
      throw new ToolError("bad_input", k);
  if (args["integration"] !== CALDAV_INTEGRATION)
    throw new ToolError("bad_input", "integration");
  const action = args["action"];
  if (!isProposalAction(action)) throw new ToolError("bad_input", "action");
  const kind = itemKindOf(action);
  const verb = verbOf(action);

  // 1. The grant.
  const held = await ctx.grants.capabilities(run.botId, CALDAV_INTEGRATION);
  if (!held?.includes("action")) throw new ToolError("not_granted");

  const raw = args["fields"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new ToolError("bad_input", "fields");
  const fields = raw as Record<string, unknown>;

  // 2. No attendees; nothing undeclared.
  const specs = modelFieldSpecs(action);
  for (const k of Object.keys(fields))
    if (ATTENDEE_KEYS.includes(k.toLowerCase()))
      throw new ToolError("attendees_refused");
  for (const k of Object.keys(fields))
    if (!Object.hasOwn(specs, k)) throw new ToolError("bad_input", k);

  // 3. Declared types and limits.
  const checked = checkInput(specs, fields);
  if (!checked.ok) throw new ToolError("bad_input", checked.field ?? "fields");
  const values: Record<string, unknown> = { ...checked.value };
  const itemId = values["itemId"];
  delete values["itemId"];
  if (verb !== "create" && !isUuid(itemId))
    throw new ToolError("not_brokk_item");

  // 4. Event and task rules on what is given.
  if (verb === "create" && kind === "event" && values["allDay"] === undefined)
    throw new ToolError("bad_input", "allDay");
  if (verb !== "delete") checkRules(kind, values);

  // 5. The date range. Phase 11: the bot's user's calendar account.
  const caldav =
    (ctx as { caldav?: CaldavAccess }).caldav ??
    caldavAccess((await botUserId(q, run.botId)) ?? "");
  const settings = caldav?.settings;
  checkRange(
    values,
    settings?.proposalPastDays ?? 30,
    settings?.proposalFutureDays ?? 1830,
  );

  if (!caldav) throw new ToolError("integration_unavailable");

  let before: Record<string, unknown> | null = null;
  let itemVersion: string | null = null;
  let storedItemId: string | null = null;
  if (verb === "create") {
    // 6. The target collection.
    const botRows = await q<{ settings: Record<string, unknown> | null }[]>`
      select settings from bots where id = ${run.botId}`;
    const setting =
      botRows[0]?.settings?.[
        kind === "event" ? "targetCalendar" : "targetTaskList"
      ];
    values["collection"] = await targetCollection(
      caldav,
      kind,
      values["collection"],
      setting,
    );
  } else {
    // 7. Only an item a finished proposal created, as it is now.
    const rows = await q<ItemRow[]>`
      select id, kind, item_ref, state, version from calendar_items where id = ${itemId as string}`;
    const row = rows[0];
    if (!row || row.state !== "present" || row.kind !== kind)
      throw new ToolError("not_brokk_item");
    let item: CaldavItem;
    try {
      item = (
        await caldav.read<GetItemResult>("get_item", { itemRef: row.item_ref })
      ).item;
    } catch (err) {
      if (
        err instanceof IntegrationError &&
        (err.code === "not_found" || err.code === "unknown_read")
      ) {
        throw new ToolError(
          err.code === "not_found" ? "not_found" : "internal",
        );
      }
      unavailable(err);
    }
    before = itemValues(item);
    itemVersion = item.version;
    storedItemId = row.id;
    if (verb === "change") {
      if (Object.keys(values).length === 0 || sameValues(values, before))
        throw new ToolError("no_change");
      checkRules(kind, mergedForRules(before, values));
    }
  }

  // 8. The basis.
  const source = await sourceOf(q, run, args["basis"]);

  return {
    action,
    after: values,
    before,
    itemId: storedItemId,
    itemVersion,
    source,
  };
}

/** The item's values with the change laid over them, for the event rules. */
function mergedForRules(
  before: Readonly<Record<string, unknown>>,
  change: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...before };
  if (change["allDay"] === true) {
    delete out["start"];
    delete out["end"];
  } else if (change["allDay"] === false) {
    delete out["startDate"];
    delete out["endDate"];
  }
  if ("due" in change) delete out["dueDate"];
  if ("dueDate" in change) delete out["due"];
  return { ...out, ...change };
}
