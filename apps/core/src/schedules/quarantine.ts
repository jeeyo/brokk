// Pausing (addendum, "Pausing"). A failed run that counts adds one to its
// timer's or trigger's failure streak; a succeeded run sets it to 0; skipped
// and cancelled runs change nothing. At BROKK_PAUSE_AFTER_FAILURES the timer
// or trigger is paused.

import { getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { iso, type Q } from "../runs/sql.js";
import { takeBack } from "../watches/handover.js";
import type { RunFailure, RunStatus } from "../services.js";

const log = getLogger("schedules");

/** Failures that do not count toward pausing. */
const NOT_COUNTED: readonly RunFailure[] = [
  "checkpoint_failed",
  "interrupted_by_restart",
  "cancelled",
];

export function countsTowardPause(
  status: RunStatus,
  failure: RunFailure | null,
): boolean {
  return (
    status === "failed" && (failure === null || !NOT_COUNTED.includes(failure))
  );
}

export async function applyRunOutcome(
  q: Q,
  run: {
    id?: string;
    timer_id: string | null;
    trigger_id: string | null;
    watch_id?: string | null;
  },
  status: RunStatus,
  failure: RunFailure | null,
  pauseAfter: number,
): Promise<"paused" | "counted" | "reset" | "unchanged"> {
  // Phase 13: what a watch gave a failed run waits for the next one.
  if (run.id && status === "failed") await takeBack(q, run.id);
  const table = run.timer_id
    ? "timers"
    : run.trigger_id
      ? "triggers"
      : run.watch_id
        ? "watches"
        : undefined;
  const id = run.timer_id ?? run.trigger_id ?? run.watch_id;
  if (!table || !id) return "unchanged";
  if (status === "succeeded") {
    await q`update ${q(table)} set failure_streak = 0 where id = ${id}`;
    return "reset";
  }
  if (!countsTowardPause(status, failure)) return "unchanged";
  const rows = await q<{ failure_streak: number; paused_at: string | null }[]>`
    update ${q(table)} set failure_streak = failure_streak + 1 where id = ${id}
    returning failure_streak, paused_at`;
  const r = rows[0];
  if (!r) return "unchanged";
  if (r.failure_streak >= pauseAfter && r.paused_at === null) {
    await q`update ${q(table)} set paused_at = ${iso(now())}::timestamptz where id = ${id}`;
    log.warn("schedule.paused", {
      ...(table === "timers"
        ? { kind: "timer", "timer.id": id }
        : table === "triggers"
          ? { kind: "trigger", "trigger.id": id }
          : { kind: "watch", "watch.id": id }),
      count: r.failure_streak,
    });
    return "paused";
  }
  return "counted";
}
