// Confirm, dismiss and retry (addendum, "Confirmation card flow", steps 3 to
// 6). Confirm moves `proposed` to `approved` with a conditional update, so a
// double press does nothing twice; the change is carried out in the same
// transaction (inside a savepoint, so a failed change leaves only the state).

import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { RUNS_DEFAULTS } from "../config.js";
import {
  cleanText,
  cleanTitle,
  deletePageRow,
  botUserId,
  existingSharedIds,
  pageById,
  sharedPageCount,
  sharedTitleTaken,
} from "../memory/pages.js";
import type { RunInstruments } from "../observe/instruments.js";
import { insertRun } from "../runs/queue.js";
import { inTx, iso, json, type Q, type Sql } from "../runs/sql.js";
import {
  checkTriggerIntegration,
  triggersOn,
  insertTimer,
  insertTrigger,
  timerChanges,
  timerValues,
  triggerChanges,
  triggerValues,
  updateTimerRow,
  updateTriggerRow,
} from "../schedules/store.js";
import {
  insertWatch,
  mayWatch,
  updateWatchRow,
  watchChanges,
  watchValues,
} from "../watches/store.js";
import { watchTimings } from "../watches/timing.js";
import { ServiceError, type RequestFailure } from "../services.js";
import {
  BOT_INSTRUCTIONS_MAX,
  isBotName,
  putGrant,
  updateBot,
} from "../bots/store.js";
import type { RequestRow } from "./confirm-card.js";
import { requestRow } from "./store.js";

const log = getLogger("requests");

/** A planned failure of the change; any other error is `internal`. */
export class ConfirmFailure extends Error {
  readonly code: RequestFailure;
  constructor(code: RequestFailure) {
    super(code);
    this.name = "ConfirmFailure";
    this.code = code;
  }
}

/** Runs `check`; a ServiceError (bad input) becomes `invalid_now`. */
function valid<T>(check: () => T): T {
  try {
    return check();
  } catch (err) {
    if (err instanceof ServiceError) throw new ConfirmFailure("invalid_now");
    throw err;
  }
}

async function sameVersion(
  q: Q,
  table: "timers" | "triggers" | "watches" | "bots",
  r: RequestRow,
): Promise<boolean> {
  const rows = await q<{ same: boolean | null }[]>`
    select (t.updated_at = q.target_version) as same
    from ${q(table)} t, requests q where t.id = ${r.target_id} and q.id = ${r.id}`;
  return rows[0]?.same === true;
}

async function exists(
  q: Q,
  table: "timers" | "triggers" | "watches" | "bots",
  id: string | null,
): Promise<boolean> {
  if (!id) return false;
  const rows = await q`select 1 from ${q(table)} where id = ${id} for update`;
  return rows.length > 0;
}

export interface ConfirmOptions {
  triggerCollectSeconds: number;
  /** The platform's time zone, for a watch's relative dates. */
  timeZone?: string;
  /** Shared pages in all (BROKK_MEMORY_SHARED_PAGES); the default when absent. */
  memorySharedPages?: number;
  /** Longest page body (BROKK_MEMORY_PAGE_MAX_CHARS); the default when absent. */
  memoryPageMaxChars?: number;
}

/** A shared page's new values from a request's `after`, checked again now. */
async function sharedValues(
  q: Q,
  userId: string,
  after: Record<string, unknown>,
  o: ConfirmOptions,
): Promise<{ title: string; text: string; links: string[] }> {
  const title = cleanTitle(after["title"]);
  const text = cleanText(
    after["text"],
    o.memoryPageMaxChars ?? RUNS_DEFAULTS.memoryPageMaxChars,
  );
  if (title === undefined || text === undefined)
    throw new ConfirmFailure("invalid_now");
  const raw = Array.isArray(after["links"]) ? after["links"] : [];
  const ids = raw.flatMap((l: unknown) =>
    l && typeof l === "object" && typeof (l as { id?: unknown }).id === "string"
      ? [(l as { id: string }).id]
      : [],
  );
  // Links to pages deleted since the request are left out.
  return { title, text, links: await existingSharedIds(q, userId, ids) };
}

async function botName(q: Q, id: string): Promise<string | null> {
  const rows = await q<
    { name: string }[]
  >`select name from bots where id = ${id}`;
  return rows[0]?.name ?? null;
}

/** Shared-page requests (Phase 4 addendum, "The shared-page confirmation request"). */
async function executeSharedPage(
  q: Q,
  r: RequestRow,
  o: ConfirmOptions,
): Promise<Record<string, unknown>> {
  const after = r.after ?? {};
  const at = iso(now());
  const readChat = after["runReadChat"] === true;
  // Phase 11: shared pages are the bot's user's.
  const userId = await botUserId(q, r.bot_id);
  if (!userId) throw new ConfirmFailure("invalid_now");
  const isUnique = (err: unknown) =>
    (err as { code?: unknown } | null)?.code === "23505";
  switch (r.action) {
    case "create": {
      const v = await sharedValues(q, userId, after, o);
      if (await sharedTitleTaken(q, userId, v.title))
        throw new ConfirmFailure("invalid_now");
      if (
        (await sharedPageCount(q, userId)) >=
        (o.memorySharedPages ?? RUNS_DEFAULTS.memorySharedPages)
      )
        throw new ConfirmFailure("invalid_now");
      try {
        const rows = await q<{ id: string }[]>`
          insert into memory_pages (scope, writer_bot_id, writer_name, title, body, links,
            source_run_id, source_request_id, written_by, run_origin, run_read_chat,
            created_at, updated_at)
          values ('shared', ${r.bot_id}, ${await botName(q, r.bot_id)}, ${v.title}, ${v.text},
            ${v.links}::uuid[], ${r.run_id}, ${r.id}, 'run', 'owner', ${readChat},
            ${at}::timestamptz, ${at}::timestamptz)
          returning id`;
        return { pageId: (rows[0] as { id: string }).id };
      } catch (err) {
        if (isUnique(err)) throw new ConfirmFailure("invalid_now");
        throw err;
      }
    }
    case "edit": {
      const page = r.target_id
        ? await pageById(q, r.target_id, true)
        : undefined;
      if (!page || page.scope !== "shared")
        throw new ConfirmFailure("target_missing");
      const same = await q<{ same: boolean | null }[]>`
        select (p.updated_at = q.target_version) as same
        from memory_pages p, requests q where p.id = ${page.id} and q.id = ${r.id}`;
      if (same[0]?.same !== true) throw new ConfirmFailure("changed_since");
      if (page.writer_bot_id !== r.bot_id)
        throw new ConfirmFailure("invalid_now");
      const v = await sharedValues(q, userId, after, o);
      if (await sharedTitleTaken(q, userId, v.title, page.id))
        throw new ConfirmFailure("invalid_now");
      const links = v.links.filter((id) => id !== page.id);
      try {
        await q`
          update memory_pages set title = ${v.title}, body = ${v.text}, links = ${links}::uuid[],
            writer_name = ${await botName(q, r.bot_id)}, source_run_id = ${r.run_id},
            source_request_id = ${r.id}, written_by = 'run', run_origin = 'owner',
            run_read_chat = ${readChat}, version = version + 1, updated_at = ${at}::timestamptz
          where id = ${page.id}`;
      } catch (err) {
        if (isUnique(err)) throw new ConfirmFailure("invalid_now");
        throw err;
      }
      return { pageId: page.id };
    }
    case "delete": {
      const page = r.target_id
        ? await pageById(q, r.target_id, true)
        : undefined;
      // A page already gone counts as done.
      if (!page) return { pageId: r.target_id };
      if (page.scope !== "shared" || page.writer_bot_id !== r.bot_id)
        throw new ConfirmFailure("invalid_now");
      await deletePageRow(q, page.id);
      return { pageId: page.id };
    }
    default:
      throw new ConfirmFailure("invalid_now");
  }
}

/** Carries out an approved request. Returns `result` (ids only). */
export async function execute(
  q: Q,
  r: RequestRow,
  o: ConfirmOptions,
): Promise<Record<string, unknown>> {
  const after = r.after ?? {};
  if (r.subject === "shared_page") return executeSharedPage(q, r, o);
  switch (`${r.subject}:${r.action}`) {
    case "timer:create": {
      const v = valid(() => timerValues(after));
      return { timerId: await insertTimer(q, r.bot_id, v) };
    }
    case "trigger:create": {
      const v = valid(() => triggerValues(after, o.triggerCollectSeconds));
      if (!triggersOn(v.integration)) throw new ConfirmFailure("invalid_now");
      try {
        await checkTriggerIntegration(q, r.bot_id, v.integration);
      } catch (err) {
        // Phase 9: the access card may still be waiting; Retry after it.
        throw err instanceof ServiceError
          ? new ConfirmFailure("needs_access")
          : err;
      }
      return { triggerId: await insertTrigger(q, r.bot_id, v) };
    }
    case "watch:create": {
      const timings = await watchTimings(q);
      const v = valid(() => watchValues(after, o.timeZone ?? "UTC", timings));
      // The access card may still be waiting; Retry after it.
      if (!(await mayWatch(q, r.bot_id, v.source)))
        throw new ConfirmFailure("needs_access");
      return { watchId: await insertWatch(q, r.bot_id, v) };
    }
    case "watch:edit": {
      if (!(await exists(q, "watches", r.target_id)))
        throw new ConfirmFailure("target_missing");
      if (!(await sameVersion(q, "watches", r)))
        throw new ConfirmFailure("changed_since");
      const c = valid(() => watchChanges(after, o.timeZone ?? "UTC"));
      if (c.source && !(await mayWatch(q, r.bot_id, c.source)))
        throw new ConfirmFailure("needs_access");
      await updateWatchRow(q, r.target_id as string, c);
      return { watchId: r.target_id };
    }
    case "watch:delete": {
      // A target already gone counts as done.
      await q`delete from watches where id = ${r.target_id} and bot_id = ${r.bot_id}`;
      return { watchId: r.target_id };
    }
    case "timer:edit":
    case "trigger:edit": {
      const table = r.subject === "timer" ? "timers" : "triggers";
      if (!(await exists(q, table, r.target_id)))
        throw new ConfirmFailure("target_missing");
      if (!(await sameVersion(q, table, r)))
        throw new ConfirmFailure("changed_since");
      if (table === "timers") {
        await updateTimerRow(
          q,
          r.target_id as string,
          valid(() => timerChanges(after)),
        );
        return { timerId: r.target_id };
      }
      await updateTriggerRow(
        q,
        r.target_id as string,
        valid(() => triggerChanges(after)),
      );
      return { triggerId: r.target_id };
    }
    case "timer:delete":
    case "trigger:delete": {
      const table = r.subject === "timer" ? "timers" : "triggers";
      // A target already gone counts as done.
      await q`delete from ${q(table)} where id = ${r.target_id} and bot_id = ${r.bot_id}`;
      return { [r.subject === "timer" ? "timerId" : "triggerId"]: r.target_id };
    }
    case "setting:change": {
      if (!(await exists(q, "bots", r.target_id)))
        throw new ConfirmFailure("target_missing");
      const name = after["name"];
      if (name !== "targetCalendar" && name !== "targetTaskList")
        throw new ConfirmFailure("invalid_now");
      // Only this setting counts: a bot edited elsewhere (or the other
      // setting confirmed from the same run) does not make the card stale.
      const was = r.before?.["value"] ?? null;
      const current = await q<{ same: boolean }[]>`
        select (settings ->> ${name}) is not distinct from ${was === null ? null : String(was)}::text as same
        from bots where id = ${r.target_id}`;
      if (current[0]?.same !== true) throw new ConfirmFailure("changed_since");
      const value = after["value"] ?? null;
      if (value !== null && typeof value !== "string")
        throw new ConfirmFailure("invalid_now");
      await q`
        update bots set settings = settings || ${json({ [name]: value })}::jsonb,
          updated_at = ${iso(now())}::timestamptz
        where id = ${r.target_id}`;
      return { botId: r.target_id };
    }
    // Phase 9: a bot's own setup, as the owner asked in its conversation.
    case "instructions:change": {
      if (!(await exists(q, "bots", r.target_id)))
        throw new ConfirmFailure("target_missing");
      const text = after["instructions"];
      if (typeof text !== "string" || text.length > BOT_INSTRUCTIONS_MAX)
        throw new ConfirmFailure("invalid_now");
      // Stale only when the instructions themselves changed since the card.
      const was = r.before?.["instructions"];
      const cur = await q<{ instructions: string }[]>`
        select instructions from bots where id = ${r.target_id}`;
      if (cur[0]?.instructions !== was)
        throw new ConfirmFailure("changed_since");
      await updateBot(q, r.target_id as string, { instructions: text });
      return { botId: r.target_id };
    }
    case "name:change": {
      if (!(await exists(q, "bots", r.target_id)))
        throw new ConfirmFailure("target_missing");
      const name = after["name"];
      if (!isBotName(name)) throw new ConfirmFailure("invalid_now");
      const cur = await q<{ name: string }[]>`
        select name from bots where id = ${r.target_id}`;
      if (cur[0]?.name !== r.before?.["name"])
        throw new ConfirmFailure("changed_since");
      try {
        await updateBot(q, r.target_id as string, { name });
      } catch (err) {
        // The name was taken since the card was made.
        if (err instanceof ServiceError)
          throw new ConfirmFailure("invalid_now");
        throw err;
      }
      return { botId: r.target_id };
    }
    case "grant:change": {
      if (!(await exists(q, "bots", r.target_id)))
        throw new ConfirmFailure("target_missing");
      const integration = after["integration"];
      const caps = after["capabilities"];
      if (typeof integration !== "string" || !Array.isArray(caps))
        throw new ConfirmFailure("invalid_now");
      const had = await q<{ capabilities: string[] }[]>`
        select capabilities from bot_integration_grants
        where bot_id = ${r.target_id} and integration = ${integration}`;
      const before = r.before?.["capabilities"];
      const same = (a: unknown, b: readonly string[]) =>
        Array.isArray(a) && [...a].sort().join(",") === [...b].sort().join(",");
      if (!same(before, had[0]?.capabilities ?? []))
        throw new ConfirmFailure("changed_since");
      try {
        await putGrant(q, r.target_id as string, integration, {
          capabilities: caps,
        });
      } catch (err) {
        if (err instanceof ServiceError)
          throw new ConfirmFailure("invalid_now");
        throw err;
      }
      return { botId: r.target_id, integration };
    }
    case "handoff:handoff": {
      const toBotId = after["toBotId"];
      const task = after["task"];
      if (typeof toBotId !== "string" || !(await exists(q, "bots", toBotId))) {
        throw new ConfirmFailure("target_missing");
      }
      if (typeof task !== "string" || task.length < 1 || task.length > 2000) {
        throw new ConfirmFailure("invalid_now");
      }
      const runId = await insertRun(q, {
        botId: toBotId,
        origin: "handed_task",
        handoffRequestId: r.id,
        instruction: task,
      });
      return { runId };
    }
    default:
      throw new ConfirmFailure("invalid_now");
  }
}

async function answer(
  sql: Sql,
  id: string,
  from: "proposed" | "failed",
  o: ConfirmOptions,
  instruments?: RunInstruments,
): Promise<void> {
  const outcome = await sql.begin(async (tx) => {
    const at = iso(now());
    // Proposals are approved and retried through Phase 5's routes.
    const approved = await tx<RequestRow[]>`
      update requests set state = 'approved', attempts = attempts + 1, updated_at = ${at}::timestamptz
      where id = ${id} and state = ${from} and kind = 'confirmation' returning *`;
    const row = approved[0];
    if (!row) {
      const there = await requestRow(tx, id);
      throw new ServiceError(
        !there
          ? "not_found"
          : there.kind === "proposal"
            ? "conflict"
            : from === "proposed"
              ? "not_proposed"
              : "not_failed",
      );
    }
    await tx`update requests set state = 'executing' where id = ${id}`;
    let state: "done" | "failed" = "done";
    let failure: RequestFailure | null = null;
    let result: Record<string, unknown> | null = null;
    try {
      result = await inTx(tx, (sp) => execute(sp, row, o));
    } catch (err) {
      state = "failed";
      failure = err instanceof ConfirmFailure ? err.code : "internal";
    }
    await tx`
      update requests set state = ${state}, failure = ${failure},
        result = ${result === null ? null : json(result)}::jsonb,
        answered_at = ${at}::timestamptz, updated_at = ${at}::timestamptz
      where id = ${id}`;
    return { row, state, failure };
  });
  const seconds =
    (now().getTime() - new Date(outcome.row.created_at).getTime()) / 1000;
  instruments?.requestAnswered(outcome.row.kind, outcome.state, seconds);
  log.info("request.answered", {
    "request.id": id,
    "request.kind": outcome.row.kind,
    "request.subject": outcome.row.subject,
    "request.state": outcome.state,
    ...(outcome.failure ? { "error.type": outcome.failure } : {}),
  });
}

export function confirmRequest(
  sql: Sql,
  id: string,
  o: ConfirmOptions,
  i?: RunInstruments,
): Promise<void> {
  return answer(sql, id, "proposed", o, i);
}

export function retryRequest(
  sql: Sql,
  id: string,
  o: ConfirmOptions,
  i?: RunInstruments,
): Promise<void> {
  return answer(sql, id, "failed", o, i);
}

export async function dismissRequest(
  q: Q,
  id: string,
  i?: RunInstruments,
): Promise<void> {
  const at = iso(now());
  const rows = await q<RequestRow[]>`
    update requests set state = 'dismissed', answered_at = ${at}::timestamptz, updated_at = ${at}::timestamptz
    where id = ${id} and state = 'proposed' returning *`;
  const row = rows[0];
  if (!row) {
    const there = await requestRow(q, id);
    throw new ServiceError(there ? "not_proposed" : "not_found");
  }
  i?.requestAnswered(
    row.kind,
    "dismissed",
    (now().getTime() - new Date(row.created_at).getTime()) / 1000,
  );
  log.info("request.answered", {
    "request.id": id,
    "request.kind": row.kind,
    "request.state": "dismissed",
  });
}
