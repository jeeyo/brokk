// Timers coming due (addendum, "Coming due"). Runs every 30 seconds.

import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import type { RunsContext } from "../runs/context.js";
import { insertRun } from "../runs/queue.js";
import { iso } from "../runs/sql.js";
import { latestDue } from "./schedule.js";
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
    const due = latestDue(t.schedule, at, after, ctx.config.timeZone);
    if (!due) continue;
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
      if (at.getTime() - due.getTime() > skipMs) {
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
          startBy: new Date(due.getTime() + skipMs),
          instruction: cur.instruction,
        });
        out.queued.push(id);
      }
      await tx`update timers set last_due_at = ${iso(due)}::timestamptz where id = ${cur.id}`;
    });
  }
  return out;
}
