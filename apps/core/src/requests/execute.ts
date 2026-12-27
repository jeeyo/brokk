// Carries out approved proposals (Phase 5 addendum, "Execution"): calendar
// changes, and LINE messages, which brokk-line sends at most once per
// proposal id, so the retries below are safe for both.
//
// Every BROKK_PROPOSAL_POLL_MS the executor takes one approved proposal whose
// next attempt is due (`for update skip locked`), moves it to `executing`
// with attempts + 1 and commits, so the move from approved to executing
// happens once per approval. Then it calls brokk-caldav with the stored
// fields (and, for a change or delete, the item path and version from
// brokk's own records) and records the result. A failure to reach the
// calendar server goes back to `approved` ten seconds later, up to three
// attempts. At start, a proposal left `executing` by a restart is marked
// failed with `interrupted`, so the owner can retry it from its card.

import { FIRST_ACCOUNT } from "@brokk/integration-api";
import {
  IntegrationError,
  LINE_INTEGRATION,
  SEND_MESSAGE,
  checkMentions,
  type CaldavActionItem,
} from "@brokk/integration-api";
import {
  SpanKind,
  context as otelContext,
  errorType,
  getLogger,
  getTracer,
  type Context,
} from "@brokk/telemetry";
import { now } from "../clock.js";
import { maySend, recordSent } from "../integrations/line-send.js";
import type { CaldavAccess, LineSender } from "../integrations/registry.js";
import type { CalendarInstruments } from "../observe/calendar-instruments.js";
import { iso, json, type Q, type Sql } from "../runs/sql.js";
import type { RequestFailure } from "../services.js";
import { itemKindOf, verbOf, isProposalAction } from "./approval-card.js";
import type { ProposalAction } from "./proposal-types.js";

const log = getLogger("proposals");
const tracer = getTracer("brokk-core.proposals");

export interface ExecutorDeps {
  sql: Sql;
  /** The calendar server for one account (Phase 11: the proposing bot's user). */
  caldav: (account: string) => CaldavAccess | undefined;
  /** Sends an approved LINE message; undefined with LINE off. */
  sendLine?: () => LineSender | undefined;
  instruments?: CalendarInstruments;
  /** Defaults when `caldav` gives no settings. */
  attempts?: number;
  retrySeconds?: number;
  pollMs?: number;
}

/** The approve request's span context, kept until the first attempt. */
const approveContexts = new Map<string, Context>();

export function rememberApproveContext(id: string, ctx: Context): void {
  approveContexts.set(id, ctx);
  // Never kept long: an attempt normally starts within a poll.
  setTimeout(() => approveContexts.delete(id), 60_000).unref();
}

interface Taken {
  id: string;
  subject: string;
  action: string;
  bot_id: string;
  after: Record<string, unknown> | null;
  item_id: string | null;
  item_version: string | null;
  attempts: number;
}

/** Proposals left `executing` (a restart) become failed with `interrupted`. Returns how many. */
export async function markInterrupted(q: Q): Promise<number> {
  const at = iso(now());
  const rows = await q<{ id: string; action: string }[]>`
    update requests set state = 'failed', failure = 'interrupted',
      executing_since = null, next_attempt_at = null, updated_at = ${at}::timestamptz
    where kind = 'proposal' and state = 'executing'
    returning id, action`;
  for (const r of rows) {
    log.warn("proposal.interrupted", {
      "request.id": r.id,
      "proposal.action": r.action,
    });
  }
  return rows.length;
}

/** Takes the next due approved proposal and moves it to `executing`, in its own transaction. */
async function take(sql: Sql): Promise<Taken | undefined> {
  return sql.begin(async (tx) => {
    const at = iso(now());
    const rows = await tx<{ id: string }[]>`
      select id from requests
      where kind = 'proposal' and state = 'approved'
        and next_attempt_at <= ${at}::timestamptz
      order by next_attempt_at
      limit 1
      for update skip locked`;
    const id = rows[0]?.id;
    if (!id) return undefined;
    const moved = await tx<Taken[]>`
      update requests set state = 'executing', attempts = attempts + 1,
        executing_since = ${at}::timestamptz, updated_at = ${at}::timestamptz
      where id = ${id} and state = 'approved'
      returning id, subject, action, bot_id, after, item_id, item_version, attempts`;
    return moved[0];
  });
}

type Outcome =
  | {
      kind: "done";
      outcome: "done" | "already_applied";
      item: CaldavActionItem;
    }
  | {
      kind: "sent";
      outcome: "done" | "already_applied";
      messageId: string;
      encrypted?: boolean;
    }
  | { kind: "failed"; failure: RequestFailure; outcome: string }
  | { kind: "retry"; outcome: string };

function classify(err: unknown): Outcome {
  if (err instanceof IntegrationError) {
    switch (err.code as string) {
      case "changed_since":
        return {
          kind: "failed",
          failure: "changed_since",
          outcome: "changed_since",
        };
      case "not_found":
        return {
          kind: "failed",
          failure: "target_missing",
          outcome: "not_found",
        };
      case "unconfirmed":
        return {
          kind: "failed",
          failure: "unconfirmed",
          outcome: "unconfirmed",
        };
      case "refused":
        return { kind: "failed", failure: "refused", outcome: "refused" };
      case "plain_only":
        return {
          kind: "failed",
          failure: "plain_only",
          outcome: "plain_only",
        };
      case "bad_input":
      case "unknown_action":
        return { kind: "failed", failure: "invalid_now", outcome: "bad_input" };
      default:
        // unavailable, upstream_unavailable, internal, a mismatched declaration.
        return { kind: "retry", outcome: "upstream_unavailable" };
    }
  }
  return { kind: "retry", outcome: "upstream_unavailable" };
}

async function call(
  sql: Sql,
  caldav: CaldavAccess | undefined,
  p: Taken,
  action: ProposalAction,
): Promise<Outcome> {
  if (!caldav) return { kind: "retry", outcome: "upstream_unavailable" };
  const fields: Record<string, unknown> = { ...(p.after ?? {}) };
  if (verbOf(action) !== "create") {
    const rows = p.item_id
      ? await sql<{ item_ref: string }[]>`
          select item_ref from calendar_items where id = ${p.item_id}`
      : [];
    const ref = rows[0]?.item_ref;
    if (!ref)
      return {
        kind: "failed",
        failure: "target_missing",
        outcome: "not_found",
      };
    fields["itemRef"] = ref;
    fields["ifMatch"] = p.item_version ?? "";
  }
  try {
    const answer = await caldav.action(action, p.id, fields);
    const item = answer.item as unknown as CaldavActionItem;
    return { kind: "done", outcome: answer.outcome, item };
  } catch (err) {
    return classify(err);
  }
}

/** Sends a message, if the owner still lets the bot send to that chat. */
async function callLine(
  deps: ExecutorDeps,
  account: string,
  p: Taken,
): Promise<Outcome> {
  const chatId = p.after?.["chatId"];
  const text = p.after?.["text"];
  if (typeof chatId !== "string" || typeof text !== "string")
    return { kind: "failed", failure: "invalid_now", outcome: "bad_input" };
  // Absent on a message proposed before brokk could mention people.
  const mentions = checkMentions(text, p.after?.["mentions"] ?? []);
  if (!mentions)
    return { kind: "failed", failure: "invalid_now", outcome: "bad_input" };
  const allowed = await maySend(deps.sql, p.bot_id, chatId);
  if (!allowed)
    return { kind: "failed", failure: "not_allowed", outcome: "not_allowed" };
  const send = deps.sendLine?.();
  if (!send) return { kind: "retry", outcome: "upstream_unavailable" };
  try {
    const answer = await send(
      account,
      p.id,
      chatId,
      text,
      allowed.allowPlain,
      mentions,
    );
    const encrypted = answer.item["encrypted"];
    return {
      kind: "sent",
      outcome: answer.outcome,
      messageId: String(answer.item["messageId"] ?? ""),
      ...(typeof encrypted === "boolean" ? { encrypted } : {}),
    };
  } catch (err) {
    return classify(err);
  }
}

async function record(
  sql: Sql,
  p: Taken,
  account: string,
  o: Outcome,
  maxAttempts: number,
  retrySeconds: number,
): Promise<"done" | "failed" | "retry"> {
  const at = now();
  return sql.begin(async (tx) => {
    if (o.kind === "sent") {
      await tx`
        update requests set state = 'done',
          result = ${json({ messageId: o.messageId, outcome: o.outcome, ...(o.encrypted === undefined ? {} : { encrypted: o.encrypted }) })}::jsonb,
          failure = null, executing_since = null, next_attempt_at = null,
          updated_at = ${iso(at)}::timestamptz
        where id = ${p.id} and state = 'executing'`;
      await recordSent(tx, account, o.messageId, p.bot_id);
      return "done";
    }
    if (o.kind === "done") {
      const action = p.action as ProposalAction;
      const kind = itemKindOf(action);
      const verb = verbOf(action);
      const itemRef = o.item?.itemRef ?? "";
      const itemId = verb === "create" ? p.id : p.item_id;
      const result = { itemId, itemRef, outcome: o.outcome };
      const updated = await tx`
        update requests set state = 'done', result = ${json(result)}::jsonb,
          failure = null, executing_since = null, next_attempt_at = null,
          updated_at = ${iso(at)}::timestamptz
        where id = ${p.id} and state = 'executing'`;
      if (updated.count === 0) return "done";
      if (verb === "create") {
        const collection = String(p.after?.["collection"] ?? "");
        await tx`
          insert into calendar_items (id, kind, collection, item_ref, uid, created_request_id,
            created_by_bot_id, version, state, created_at, updated_at)
          values (${p.id}, ${kind}, ${collection}, ${itemRef}, ${o.item?.uid ?? `brokk-${p.id}`},
            ${p.id}, ${p.bot_id}, ${o.item?.version ?? null}, 'present',
            ${iso(at)}::timestamptz, ${iso(at)}::timestamptz)
          on conflict do nothing`;
      } else if (verb === "change" && p.item_id) {
        await tx`
          update calendar_items set version = ${o.item?.version ?? null},
            updated_at = ${iso(at)}::timestamptz
          where id = ${p.item_id}`;
      } else if (p.item_id) {
        await tx`
          update calendar_items set state = 'deleted', deleted_at = ${iso(at)}::timestamptz,
            updated_at = ${iso(at)}::timestamptz
          where id = ${p.item_id}`;
      }
      return "done";
    }
    if (o.kind === "retry" && p.attempts < maxAttempts) {
      const next = new Date(at.getTime() + retrySeconds * 1000);
      await tx`
        update requests set state = 'approved', executing_since = null,
          next_attempt_at = ${iso(next)}::timestamptz, updated_at = ${iso(at)}::timestamptz
        where id = ${p.id} and state = 'executing'`;
      return "retry";
    }
    const failure: RequestFailure =
      o.kind === "failed" ? o.failure : "unavailable";
    await tx`
      update requests set state = 'failed', failure = ${failure},
        executing_since = null, next_attempt_at = null, updated_at = ${iso(at)}::timestamptz
      where id = ${p.id} and state = 'executing'`;
    return "failed";
  });
}

/** Takes and carries out at most one due proposal. True when one was taken. */
export async function executeOne(deps: ExecutorDeps): Promise<boolean> {
  const p = await take(deps.sql);
  if (!p) return false;
  const owner = await deps.sql<{ user_id: string }[]>`
    select user_id from bots where id = ${p.bot_id}`;
  const account = owner[0]?.user_id ?? "";
  const isMessage = p.subject === LINE_INTEGRATION && p.action === SEND_MESSAGE;
  const caldav = deps.caldav(account);
  const settings = caldav?.settings;
  const maxAttempts = settings?.proposalAttempts ?? deps.attempts ?? 3;
  const retrySeconds =
    settings?.proposalRetrySeconds ?? deps.retrySeconds ?? 10;
  if (!isMessage && !isProposalAction(p.action)) {
    await deps.sql`
      update requests set state = 'failed', failure = 'invalid_now', executing_since = null,
        updated_at = ${iso(now())}::timestamptz
      where id = ${p.id} and state = 'executing'`;
    return true;
  }
  const action = p.action;
  const parent = approveContexts.get(p.id) ?? otelContext.active();
  approveContexts.delete(p.id);
  await tracer.startActiveSpan(
    "proposal.execute",
    {
      kind: SpanKind.INTERNAL,
      attributes: {
        "request.id": p.id,
        "proposal.action": action,
        "item.kind": isMessage
          ? "message"
          : itemKindOf(action as ProposalAction),
        attempt: p.attempts,
      },
    },
    parent,
    async (span) => {
      const started = performance.now();
      try {
        const o = isMessage
          ? await callLine(deps, account, p)
          : await call(deps.sql, caldav, p, action as ProposalAction);
        span.setAttribute("action.outcome", o.outcome);
        const ms = Math.round(performance.now() - started);
        deps.instruments?.execution(action, o.outcome, ms);
        const end = await record(
          deps.sql,
          p,
          account,
          o,
          maxAttempts,
          retrySeconds,
        );
        if (end === "done") {
          log.info("proposal.executed", {
            "request.id": p.id,
            "proposal.action": action,
            "action.outcome": o.outcome,
            attempt: p.attempts,
          });
        } else if (end === "failed") {
          log.warn("proposal.failed", {
            "request.id": p.id,
            "proposal.action": action,
            "error.type": o.kind === "failed" ? o.failure : "unavailable",
            attempt: p.attempts,
          });
        }
        if (end !== "retry") deps.instruments?.finished(action, p.attempts);
        span.setAttribute("outcome", end === "done" ? "ok" : end);
      } catch (err) {
        span.setAttribute("outcome", "error");
        span.setAttribute("error.type", errorType(err));
        throw err;
      } finally {
        span.end();
      }
    },
  );
  return true;
}

export interface Executor {
  stop(): Promise<void>;
  /** Runs one poll now (tests). */
  tick(): Promise<void>;
}

/** Marks left-over `executing` proposals failed, then polls. */
export function startExecutor(deps: ExecutorDeps): Executor {
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  const pollMs =
    deps.caldav(FIRST_ACCOUNT)?.settings.proposalPollMs ?? deps.pollMs ?? 1000;

  const tick = async () => {
    try {
      // Drain what is due, one at a time.
      while (!stopped && (await executeOne(deps))) {
        /* next */
      }
    } catch (err) {
      log.error("proposal.executor_failed", { "error.type": errorType(err) });
    }
  };

  running = markInterrupted(deps.sql)
    .then(() => undefined)
    .catch((err: unknown) => {
      log.error("proposal.executor_failed", { "error.type": errorType(err) });
    });
  const timer = setInterval(() => {
    running = running.then(tick);
  }, pollMs);
  timer.unref();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
    tick: async () => {
      running = running.then(tick);
      await running;
    },
  };
}
