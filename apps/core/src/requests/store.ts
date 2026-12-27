// Confirmation requests: storing, reading, and expiry (addendum,
// "Confirmation card flow"). A request changes nothing until the owner
// confirms it (confirm.ts).

import { SEND_MESSAGE } from "@brokk/integration-api";
import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import type { RunEventBus } from "../runs/events.js";
import { iso, json, type Q } from "../runs/sql.js";
import { addTurn } from "../runs/turns.js";
import {
  PAGE_DEFAULT,
  PAGE_MAX,
  ServiceError,
  type CardView,
  type RequestFilter,
} from "../services.js";
import { plainKey, toApprovalCard } from "./approval-card.js";
import { chatIdsOf, toCard, type RequestRow } from "./confirm-card.js";

const log = getLogger("requests");

export const DAY_MS = 24 * 60 * 60_000;

export interface NewRequest {
  subject:
    | "timer"
    | "trigger"
    | "watch"
    | "setting"
    | "handoff"
    | "shared_page"
    | "instructions"
    | "name"
    | "grant";
  action: "create" | "edit" | "delete" | "change" | "handoff";
  botId: string;
  runId: string;
  conversationId: string | null;
  relayConversationId: string | null;
  targetId: string | null;
  targetVersion: Date | string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}

/**
 * Stores a `proposed` request and adds a `card` turn to its conversation
 * (and to the relay conversation). Returns the request id.
 */
export async function createRequest(
  q: Q,
  r: NewRequest,
  expiryDays: number,
  bus?: RunEventBus,
): Promise<string> {
  const at = now();
  // Kept as the database wrote it (microseconds), so confirm.ts can compare exactly.
  const targetVersion =
    r.targetVersion === null
      ? null
      : typeof r.targetVersion === "string"
        ? r.targetVersion
        : r.targetVersion.toISOString();
  const rows = await q<{ id: string }[]>`
    insert into requests (kind, subject, action, bot_id, run_id, conversation_id,
      relay_conversation_id, target_id, target_version, state, before, after,
      expires_at, created_at, updated_at)
    values ('confirmation', ${r.subject}, ${r.action}, ${r.botId}, ${r.runId},
      ${r.conversationId}, ${r.relayConversationId}, ${r.targetId},
      ${targetVersion}::timestamptz, 'proposed',
      ${r.before === null ? null : json(r.before)}::jsonb,
      ${r.after === null ? null : json(r.after)}::jsonb,
      ${iso(new Date(at.getTime() + expiryDays * DAY_MS))}::timestamptz,
      ${iso(at)}::timestamptz, ${iso(at)}::timestamptz)
    returning id`;
  const id = (rows[0] as { id: string }).id;
  for (const conv of [r.conversationId, r.relayConversationId]) {
    if (conv)
      await addTurn(q, conv, { role: "card", requestId: id, runId: r.runId });
  }
  bus?.emit(r.runId, { type: "card", requestId: id });
  log.info("request.created", {
    "request.id": id,
    "request.kind": "confirmation",
    "request.subject": r.subject,
    "run.id": r.runId,
    "bot.id": r.botId,
  });
  return id;
}

export interface NewProposal {
  /** The integration that carries it out. */
  subject: "caldav" | "line";
  action: string;
  botId: string;
  runId: string;
  conversationId: string | null;
  relayConversationId: string | null;
  itemId: string | null;
  itemVersion: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  source: unknown;
  coverage: unknown;
}

/**
 * Stores a `proposed` proposal (Phase 5 addendum, "Validation",
 * last step) and adds a `card` turn to its conversation and to the relay
 * conversation. Returns the request id.
 */
export async function createProposal(
  q: Q,
  r: NewProposal,
  expiryDays: number,
  bus?: RunEventBus,
): Promise<string> {
  const at = now();
  const rows = await q<{ id: string }[]>`
    insert into requests (kind, subject, action, bot_id, run_id, conversation_id,
      relay_conversation_id, item_id, item_version, state, before, after, source, coverage,
      expires_at, created_at, updated_at)
    values ('proposal', ${r.subject}, ${r.action}, ${r.botId}, ${r.runId},
      ${r.conversationId}, ${r.relayConversationId}, ${r.itemId}, ${r.itemVersion},
      'proposed',
      ${r.before === null ? null : json(r.before)}::jsonb,
      ${json(r.after)}::jsonb, ${json(r.source)}::jsonb, ${json(r.coverage)}::jsonb,
      ${iso(new Date(at.getTime() + expiryDays * DAY_MS))}::timestamptz,
      ${iso(at)}::timestamptz, ${iso(at)}::timestamptz)
    returning id`;
  const id = (rows[0] as { id: string }).id;
  for (const conv of new Set([r.conversationId, r.relayConversationId])) {
    if (conv)
      await addTurn(q, conv, { role: "card", requestId: id, runId: r.runId });
  }
  bus?.emit(r.runId, { type: "card", requestId: id });
  log.info("proposal.created", {
    "request.id": id,
    "request.kind": "proposal",
    "request.subject": r.subject,
    "proposal.action": r.action,
    "run.id": r.runId,
    "bot.id": r.botId,
  });
  return id;
}

export async function requestRow(
  q: Q,
  id: string,
  lock = false,
): Promise<RequestRow | undefined> {
  const rows = lock
    ? await q<RequestRow[]>`select * from requests where id = ${id} for update`
    : await q<RequestRow[]>`select * from requests where id = ${id}`;
  return rows[0];
}

/**
 * Latest stored chat name for each chat id, among the accounts of the
 * given bots' users (Phase 11: a chat id another user also has must not
 * show that user's name for it).
 */
export async function chatNames(
  q: Q,
  ids: readonly string[],
  botIds: readonly string[],
): Promise<Record<string, string | null>> {
  if (ids.length === 0) return {};
  const rows = await q<{ chat_id: string; chat_name: string | null }[]>`
    select distinct on (chat_id) chat_id, chat_name from events
    where chat_id = any(${ids as string[]}::text[]) and chat_name is not null
      and account in (select user_id from bots where id = any(${botIds as string[]}::uuid[]))
    order by chat_id, seq desc`;
  const out: Record<string, string | null> = Object.fromEntries(
    ids.map((id) => [id, null]),
  );
  for (const r of rows) out[r.chat_id] = r.chat_name;
  return out;
}

export async function cardsFor(
  q: Q,
  rows: readonly RequestRow[],
  timeZone: string,
  messageLimit?: number,
): Promise<CardView[]> {
  if (rows.length === 0) return [];
  const botIds = [...new Set(rows.map((r) => r.bot_id))];
  const bots = await q<{ id: string; name: string }[]>`
    select id, name from bots where id = any(${botIds}::uuid[])`;
  const names = new Map(bots.map((b) => [b.id, b.name]));
  const chats = await chatNames(
    q,
    [...new Set(rows.flatMap(chatIdsOf))],
    botIds,
  );
  const plain = rows.some((r) => r.action === SEND_MESSAGE)
    ? await q<{ bot_id: string; chat_id: string }[]>`
        select bot_id, chat_id from bot_line_send_chats
        where allow_plain and bot_id = any(${botIds}::uuid[])`
    : [];
  const ctx = {
    timeZone,
    chatNames: chats,
    plainChats: new Set(plain.map((p) => plainKey(p.bot_id, p.chat_id))),
    ...(messageLimit !== undefined ? { messageLimit } : {}),
  };
  return rows.map((r) =>
    r.kind === "proposal"
      ? toApprovalCard(r, names.get(r.bot_id) ?? "", ctx)
      : toCard(r, names.get(r.bot_id) ?? "", ctx),
  );
}

export async function card(
  q: Q,
  id: string,
  timeZone: string,
  messageLimit?: number,
): Promise<CardView> {
  const row = await requestRow(q, id);
  if (!row) throw new ServiceError("not_found");
  return (await cardsFor(q, [row], timeZone, messageLimit))[0] as CardView;
}

const STATES = [
  "proposed",
  "approved",
  "executing",
  "done",
  "failed",
  "dismissed",
  "expired",
];

export async function listCards(
  q: Q,
  f: RequestFilter,
  timeZone: string,
  messageLimit?: number,
): Promise<CardView[]> {
  if (f.state !== undefined && !STATES.includes(f.state))
    throw new ServiceError("bad_input", "state");
  if (
    f.kind !== undefined &&
    f.kind !== "confirmation" &&
    f.kind !== "proposal"
  )
    throw new ServiceError("bad_input", "kind");
  const limit = clampLimit(f.limit);
  const before = await beforeTime(q, "requests", f.before);
  const rows = await q<RequestRow[]>`
    select * from requests
    where (${f.state ?? null}::text is null or state = ${f.state ?? null})
      and (${f.botId ?? null}::uuid is null or bot_id = ${f.botId ?? null}::uuid)
      and (${f.userId ?? null}::uuid is null or bot_id in (select id from bots where user_id = ${f.userId ?? null}::uuid))
      and (${f.kind ?? null}::text is null or kind = ${f.kind ?? null})
      and (${before}::timestamptz is null or created_at < ${before}::timestamptz)
    order by (state = 'proposed') desc, created_at desc
    limit ${limit}`;
  return cardsFor(q, rows, timeZone, messageLimit);
}

export function clampLimit(
  limit: number | undefined,
  fallback = PAGE_DEFAULT,
): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(PAGE_MAX, Math.floor(limit)));
}

/** `before` as a time: an ISO time, or the `created_at` of the row with that id. */
export async function beforeTime(
  q: Q,
  table:
    "requests" | "runs" | "feed_posts" | "alerts" | "conversations" | "views",
  before: string | undefined,
): Promise<string | null> {
  if (before === undefined || before === "") return null;
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      before,
    )
  ) {
    const column = table === "runs" ? q`queued_at` : q`created_at`;
    const rows = await q<{ at: string }[]>`
      select ${column} as at from ${q(table)} where id = ${before}`;
    if (!rows[0]) throw new ServiceError("bad_input", "before");
    return new Date(rows[0].at).toISOString();
  }
  const t = Date.parse(before);
  if (Number.isNaN(t)) throw new ServiceError("bad_input", "before");
  return new Date(t).toISOString();
}

/** Moves `proposed` requests past `expires_at` to `expired`. Returns how many. */
export async function expireRequests(q: Q): Promise<number> {
  const rows = await q<{ id: string; created_at: string }[]>`
    update requests set state = 'expired', updated_at = ${iso(now())}::timestamptz
    where state = 'proposed' and expires_at <= ${iso(now())}::timestamptz
    returning id, created_at`;
  for (const r of rows) {
    log.info("request.expired", {
      "request.id": r.id,
      "request.state": "expired",
    });
  }
  return rows.length;
}
