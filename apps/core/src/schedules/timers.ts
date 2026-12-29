// Timers coming due (addendum, "Coming due"), and failed timer runs whose
// retry is due (retry.ts). Runs every 30 seconds. Each timer starts a little
// after its set time (startDelayMs), so that many set to the same time do not
// all reach the model server at once.

import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import type { RunsContext } from "../runs/context.js";
import { insertRun } from "../runs/queue.js";
import { iso } from "../runs/sql.js";
import { latestDue, startDelayMs } from "./schedule.js";
import type { TimerRow } from "./store.js";

const log = getLogger("schedules");
export const TIMER_TICK_MS = 30_000;

export interface TimerTickResult {
  queued: string[];
  skipped: string[];
}

export async function timerTick(
  ctx: Pick<RunsContext, "sql" | "config" | "instruments">,
): Promise<TimerTickResult> {
  const out: TimerTickResult = { queued: [], skipped: [] };
  const timers = await ctx.sql<TimerRow[]>`
    select * from timers where enabled and paused_at is null order by created_at`;
  const at = now();
  const skipMs = ctx.config.timerSkipMinutes * 60_000;
  for (const t of timers) {
    const after = new Date(t.last_due_at ?? t.created_at);
    const delayMs = startDelayMs(t.id, ctx.config.timerSpreadSeconds);
    const due = latestDue(
      t.schedule,
      new Date(at.getTime() - delayMs),
      after,
      ctx.config.timeZone,
    );
    if (!due) {
      if (t.retry_at && new Date(t.retry_at).getTime() <= at.getTime()) {
        const id = await queueRetry(ctx, t.id, at);
        if (id) out.queued.push(id);
      }
      continue;
    }
    await ctx.sql.begin(async (tx) => {
      const locked = await tx<
        TimerRow[]
      >`select * from timers where id = ${t.id} for update`;
      const cur = locked[0];
      if (!cur || !cur.enabled || cur.paused_at !== null) return;
      if (
        cur.last_due_at &&
        new Date(cur.last_due_at).getTime() >= due.getTime()
      )
        return;
      if (at.getTime() - due.getTime() - delayMs > skipMs) {
        const id = await insertRun(tx, {
          botId: cur.bot_id,
          origin: "timer",
          status: "skipped",
          timerId: cur.id,
          instruction: cur.instruction,
        });
        ctx.instruments.timerSkipped();
        out.skipped.push(id);
      } else {
        // An earlier run still waiting is skipped; the new run covers its events.
        const older = await tx<{ id: string }[]>`
          update runs set status = 'skipped', ended_at = ${iso(at)}::timestamptz
          where timer_id = ${cur.id} and status = 'queued' returning id`;
        for (const o of older) {
          ctx.instruments.timerSkipped();
          log.info("run.skipped", {
            "run.id": o.id,
            "run.origin": "timer",
            "timer.id": cur.id,
          });
          out.skipped.push(o.id);
        }
        const id = await insertRun(tx, {
          botId: cur.bot_id,
          origin: "timer",
          timerId: cur.id,
          startBy: new Date(due.getTime() + delayMs + skipMs),
          instruction: cur.instruction,
        });
        out.queued.push(id);
      }
      await tx`update timers set last_due_at = ${iso(due)}::timestamptz,
        retry_at = null, retry_count = 0 where id = ${cur.id}`;
    });
  }
  return out;
}

/** Queues the retry of a timer's failed run, unless it was dropped meanwhile. */
async function queueRetry(
  ctx: Pick<RunsContext, "sql" | "config">,
  timerId: string,
  at: Date,
): Promise<string | undefined> {
  return ctx.sql.begin(async (tx) => {
    const [cur] = await tx<TimerRow[]>`
      update timers set retry_at = null
      where id = ${timerId} and enabled and paused_at is null
        and retry_at <= ${iso(at)}::timestamptz
      returning *`;
    if (!cur) return undefined;
    return insertRun(tx, {
      botId: cur.bot_id,
      origin: "timer",
      timerId: cur.id,
      startBy: new Date(at.getTime() + ctx.config.timerSkipMinutes * 60_000),
      instruction: cur.instruction,
    });
  });
}
