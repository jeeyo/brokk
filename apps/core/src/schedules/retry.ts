// Trying a failed timer run again, with a growing wait. The retry is kept on
// the timer, so it survives a restart; timers.ts queues it when it is due.
// Its messages need no care: a timer's marks move only when a run succeeds.

import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { iso, type Q } from "../runs/sql.js";
import type { RunFailure } from "../services.js";
import { nextDue, startDelayMs } from "./schedule.js";
import type { TimerRow } from "./store.js";

const log = getLogger("schedules");

/** Minutes to wait before each retry, counted from the end of the failed run. */
export const RETRY_MINUTES: readonly number[] = [5, 15, 45];

/** Failures a new try would only repeat, or that somebody wanted. */
const NOT_RETRIED: readonly RunFailure[] = ["too_large", "cancelled"];

/**
 * When retry number `count + 1` is due, or undefined when there is none: all
 * are used, or it would not come before the timer's next set time. `delayMs`
 * keeps timers that failed together (a restart) from trying again together.
 */
export function retryTime(
  schedule: TimerRow["schedule"],
  count: number,
  at: Date,
  timeZone: string,
  delayMs = 0,
): Date | undefined {
  const minutes = RETRY_MINUTES[count];
  if (minutes === undefined) return undefined;
  const retry = new Date(at.getTime() + minutes * 60_000 + delayMs);
  const next = nextDue(schedule, at, timeZone);
  return next && retry.getTime() >= next.getTime() ? undefined : retry;
}

/** Plans a retry of a timer's failed run. False when it is not tried again. */
export async function planRetry(
  q: Q,
  run: { id: string; timer_id: string },
  failure: RunFailure | null,
  config: { timeZone: string; timerSpreadSeconds: number },
): Promise<boolean> {
  if (failure !== null && NOT_RETRIED.includes(failure)) return false;
  const [t] = await q<TimerRow[]>`
    select * from timers where id = ${run.timer_id} and enabled and paused_at is null`;
  if (!t) return false;
  const retry = retryTime(
    t.schedule,
    t.retry_count,
    now(),
    config.timeZone,
    startDelayMs(t.id, config.timerSpreadSeconds),
  );
  if (!retry) return false;
  // Not when a newer run waits: it is given the same messages. Not when this
  // run left something the owner would then see twice. What it left is looked
  // up itself, as a wait for a sandbox deletes the tool calls. A command in
  // the shell may have changed something, whatever its outcome.
  const planned = await q`
    update timers set retry_at = ${iso(retry)}::timestamptz, retry_count = retry_count + 1
    where id = ${t.id} and enabled and paused_at is null
      and retry_count = ${t.retry_count}
      and not exists (select 1 from runs r
        where r.timer_id = ${t.id} and r.id <> ${run.id} and r.status = 'queued')
      and not exists (select 1 from feed_posts where run_id = ${run.id})
      and not exists (select 1 from alerts where run_id = ${run.id})
      and not exists (select 1 from requests where run_id = ${run.id})
      and not exists (select 1 from run_tool_calls
        where run_id = ${run.id} and tool = 'shell_run')
    returning id`;
  if (planned.length === 0) return false;
  log.info("timer.retry_planned", {
    "run.id": run.id,
    "timer.id": t.id,
    count: t.retry_count + 1,
  });
  return true;
}
