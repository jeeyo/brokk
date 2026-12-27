// The run queue (addendum, "Queue"). One slot; the queue is the `runs`
// table, taken with `for update skip locked`.
//
// Phase 11 step 3, fair turns: the next run is that of the user who started
// a run least recently; within a user, the lowest priority (owner chat
// first), then the earliest `queued_at`. With one slot for everyone there is
// no per-user "at once" limit: the turns share it. A freed sandbox goes the
// same way, since its waiting runs are queued again. A run queued past the
// user's daily limit is refused: `skipped` with `daily_limit`.

import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import {
  ServiceError,
  type RunFailure,
  type RunOrigin,
  type RunStatus,
} from "../services.js";
import { applyRunOutcome } from "../schedules/quarantine.js";
import type { RunEventBus } from "./events.js";
import { PRIORITY } from "./origin.js";
import { addTurn, STOPPED_LINE } from "./turns.js";
import { dailyLimitOf } from "../users/limits.js";
import { iso, type Q, type Sql } from "./sql.js";

const log = getLogger("runs");

export interface RunRow {
  id: string;
  bot_id: string;
  origin: RunOrigin;
  timer_id: string | null;
  trigger_id: string | null;
  watch_id: string | null;
  conversation_id: string | null;
  turn_id: string | null;
  handoff_request_id: string | null;
  batch_id: string | null;
  status: RunStatus;
  failure: RunFailure | null;
  priority: number;
  queued_at: string;
  started_at: string | null;
  ended_at: string | null;
  start_by: string | null;
  deadline_at: string | null;
  session_id: string | null;
  trace_id: string | null;
  instruction: string | null;
  prompt: string | null;
  output: string | null;
  message_count: number;
  tool_calls: number;
  tokens_in: number | null;
  tokens_out: number | null;
  tokens_reasoning: number | null;
  session_ms: number | null;
  tool_ms: number | null;
  model_ms: number | null;
  content_emptied_at: string | null;
  // Phase 7
  waiting_since: string | null;
  sandbox_waits: number;
  trace_parent: string | null;
}

export interface NewRun {
  botId: string;
  origin: RunOrigin;
  status?: "queued" | "skipped";
  timerId?: string | null;
  triggerId?: string | null;
  watchId?: string | null;
  conversationId?: string | null;
  turnId?: string | null;
  handoffRequestId?: string | null;
  batchId?: string | null;
  startBy?: Date | null;
  instruction?: string | null;
}

export async function insertRun(q: Q, r: NewRun): Promise<string> {
  const at = iso(now());
  let status = r.status ?? "queued";
  let failure: RunFailure | null = null;
  if (status === "queued" && (await dailyLimitOf(q, r.botId)).reached) {
    status = "skipped";
    failure = "daily_limit";
  }
  const rows = await q<{ id: string }[]>`
    insert into runs (bot_id, origin, timer_id, trigger_id, watch_id, conversation_id, turn_id,
      handoff_request_id, batch_id, status, failure, priority, queued_at, ended_at, start_by, instruction)
    values (${r.botId}, ${r.origin}, ${r.timerId ?? null}, ${r.triggerId ?? null}, ${r.watchId ?? null},
      ${r.conversationId ?? null}, ${r.turnId ?? null}, ${r.handoffRequestId ?? null},
      ${r.batchId ?? null}, ${status}, ${failure}, ${PRIORITY[r.origin]}, ${at}::timestamptz,
      ${status === "skipped" ? at : null}::timestamptz,
      ${r.startBy ? iso(r.startBy) : null}::timestamptz, ${r.instruction ?? null})
    returning id`;
  const id = (rows[0] as { id: string }).id;
  log.info(status === "skipped" ? "run.skipped" : "run.queued", {
    "run.id": id,
    "run.origin": r.origin,
    "bot.id": r.botId,
    priority: PRIORITY[r.origin],
  });
  return id;
}

/** The conversation's owner run that has not ended, if any. */
export async function activeOwnerRun(
  q: Q,
  conversationId: string,
): Promise<{ id: string; status: RunStatus } | undefined> {
  const rows = await q<{ id: string; status: RunStatus }[]>`
    select id, status from runs where conversation_id = ${conversationId} and origin = 'owner'
      and status in ('queued', 'running', 'waiting_sandbox') limit 1`;
  return rows[0];
}

/** Whether any owner run waits for the slot. */
export async function ownerRunQueued(q: Q): Promise<boolean> {
  const rows = await q`
    select 1 from runs where origin = 'owner' and status = 'queued' limit 1`;
  return rows.length > 0;
}

/** Queues an owner run; `busy` when the conversation already has one queued or running. */
export async function queueOwnerRun(
  q: Q,
  r: { botId: string; conversationId: string; turnId: string },
): Promise<string> {
  // The conversation row is locked by the caller's turn insert (turns.ts).
  if (await activeOwnerRun(q, r.conversationId)) throw new ServiceError("busy");
  const id = await insertRun(q, {
    botId: r.botId,
    origin: "owner",
    conversationId: r.conversationId,
    turnId: r.turnId,
  });
  const [run] = await q<{ failure: string | null }[]>`
    select failure from runs where id = ${id}`;
  if (run?.failure === "daily_limit") {
    // Said in the chat, where the owner is waiting for an answer.
    const { limit } = await dailyLimitOf(q, r.botId);
    await addTurn(q, r.conversationId, {
      role: "mark",
      text: `Your daily limit of ${limit} runs is reached; it resets at midnight.`,
      runId: id,
    });
  }
  return id;
}

export async function runRow(q: Q, id: string): Promise<RunRow | undefined> {
  const rows = await q<RunRow[]>`select * from runs where id = ${id}`;
  return rows[0];
}

/**
 * Takes the next queued run and marks it `running`. A timer run past its
 * `start_by` is marked `skipped` instead, and the next one is taken.
 */
export async function takeNext(
  sql: Sql,
  onSkipped?: (run: RunRow) => void,
): Promise<RunRow | undefined> {
  for (;;) {
    const result = await sql.begin(async (tx) => {
      // Fair turns (top of file): each user's last start is read; the run
      // row itself is what is locked.
      const rows = await tx<RunRow[]>`
        with owners as (
          select b.user_id,
            (select max(r3.started_at) from runs r3 join bots b3 on b3.id = r3.bot_id
              where b3.user_id = b.user_id) as last_start
          from (select distinct b.user_id from runs r join bots b on b.id = r.bot_id
                where r.status = 'queued') b
        )
        select r.* from runs r
        join bots b on b.id = r.bot_id
        join owners o on o.user_id = b.user_id
        where r.status = 'queued'
        order by o.last_start nulls first, r.priority, r.queued_at, r.id
        limit 1 for update of r skip locked`;
      const run = rows[0];
      if (!run) return { run: undefined, skipped: false };
      const at = iso(now());
      if (run.start_by && new Date(run.start_by).getTime() < now().getTime()) {
        await tx`update runs set status = 'skipped', ended_at = ${at}::timestamptz where id = ${run.id}`;
        return { run: { ...run, status: "skipped" as const }, skipped: true };
      }
      const started = await tx<RunRow[]>`
        update runs set status = 'running', started_at = ${at}::timestamptz
        where id = ${run.id} returning *`;
      return { run: started[0], skipped: false };
    });
    if (!result.run) return undefined;
    if (!result.skipped) return result.run;
    log.info("run.skipped", {
      "run.id": result.run.id,
      "run.origin": result.run.origin,
    });
    onSkipped?.(result.run);
  }
}

/**
 * Cancels a queued run, or an owner run that waits for its sandbox;
 * `conflict` otherwise. A running owner run is stopped by the worker
 * (RunEventBus.requestStop).
 */
export async function cancelRun(q: Q, id: string): Promise<RunRow> {
  const rows = await q<RunRow[]>`
    update runs set status = 'cancelled', failure = 'cancelled', ended_at = ${iso(now())}::timestamptz
    where id = ${id} and (status = 'queued'
      or (status = 'waiting_sandbox' and origin = 'owner')) returning *`;
  const run = rows[0];
  if (run) {
    if (run.origin === "owner" && run.conversation_id)
      await addTurn(q, run.conversation_id, {
        role: "mark",
        text: STOPPED_LINE,
        runId: id,
      });
    return run;
  }
  const exists = await q`select 1 from runs where id = ${id}`;
  throw new ServiceError(exists.length ? "conflict" : "not_found");
}

/** Runs left `running` by an earlier process. */
export async function interruptedRuns(q: Q): Promise<RunRow[]> {
  return q<RunRow[]>`select * from runs where status = 'running'`;
}

// ---------------------------------------------------------------- Phase 7: runs that wait for a sandbox

/**
 * Step 3 of "Runs that wait for a sandbox": the attempt is set aside. Its
 * tool calls and `read` rows go, prompt, output and token counts are
 * cleared; the `batch` rows stay. Returns the new number of waits.
 */
export async function markWaiting(q: Q, runId: string): Promise<number> {
  await q`delete from run_tool_calls where run_id = ${runId}`;
  await q`delete from run_reads where run_id = ${runId} and source = 'read'`;
  const rows = await q<{ sandbox_waits: number }[]>`
    update runs set status = 'waiting_sandbox',
      waiting_since = coalesce(waiting_since, ${iso(now())}::timestamptz),
      sandbox_waits = sandbox_waits + 1,
      prompt = null, output = null, tokens_in = null, tokens_out = null,
      tokens_reasoning = null, session_ms = null, tool_ms = null, model_ms = null,
      tool_calls = 0, token_hash = null, session_id = null, deadline_at = null
    where id = ${runId} returning sandbox_waits`;
  return rows[0]?.sandbox_waits ?? 0;
}

/**
 * Step 4: every waiting run of the bot is queued again with its original
 * priority and `queued_at`. A timer run's `start_by` applied only to its
 * first start. Returns the ids.
 */
export async function requeueWaiting(q: Q, botId: string): Promise<string[]> {
  const rows = await q<{ id: string; origin: RunOrigin }[]>`
    update runs set status = 'queued', start_by = null, started_at = null
    where bot_id = ${botId} and status = 'waiting_sandbox' returning id, origin`;
  for (const r of rows)
    log.info("run.sandbox_requeued", {
      "run.id": r.id,
      "run.origin": r.origin,
      "bot.id": botId,
    });
  return rows.map((r) => r.id);
}

/**
 * Step 5: waiting runs fail with `sandbox_unavailable` (counts toward
 * pausing): those of one bot (its start failed), one run (it waited
 * BROKK_SANDBOX_MAX_WAITS times), or those that waited longer than
 * `waitMaxMinutes` in all.
 */
export async function failWaiting(
  sql: Sql,
  which: { botId: string } | { runId: string } | { waitMaxMinutes: number },
  pauseAfter: number,
  bus?: RunEventBus,
): Promise<string[]> {
  const ended: string[] = [];
  const cutoff =
    "waitMaxMinutes" in which
      ? iso(new Date(now().getTime() - which.waitMaxMinutes * 60_000))
      : null;
  const candidates =
    "botId" in which
      ? await sql<RunRow[]>`
          select * from runs where bot_id = ${which.botId} and status = 'waiting_sandbox'`
      : "runId" in which
        ? await sql<RunRow[]>`
          select * from runs where id = ${which.runId} and status = 'waiting_sandbox'`
        : await sql<RunRow[]>`
          select * from runs where status = 'waiting_sandbox'
            and waiting_since <= ${cutoff}::timestamptz`;
  for (const run of candidates) {
    const done = await sql.begin(async (tx) => {
      const r = await tx`
        update runs set status = 'failed', failure = 'sandbox_unavailable',
          ended_at = ${iso(now())}::timestamptz
        where id = ${run.id} and status = 'waiting_sandbox' returning id`;
      if (r.length === 0) return false;
      await applyRunOutcome(
        tx,
        run,
        "failed",
        "sandbox_unavailable",
        pauseAfter,
      );
      return true;
    });
    if (!done) continue;
    ended.push(run.id);
    log.info("run.ended", {
      "run.id": run.id,
      "run.origin": run.origin,
      "run.status": "failed",
      "run.failure": "sandbox_unavailable",
      waits: run.sandbox_waits,
    });
    bus?.emit(run.id, { type: "status", status: "failed" });
    bus?.emit(run.id, { type: "done" });
  }
  return ended;
}
