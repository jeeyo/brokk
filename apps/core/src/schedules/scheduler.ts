// The scheduler: timers every 30 seconds, triggers every 5 seconds, watches
// (Phase 13) every 30 seconds, request
// expiry every hour. Each job's failure is logged with its type only and the
// job runs again at its next turn.

import { errorType, getLogger } from "@brokk/telemetry";
import { expireRequests } from "../requests/store.js";
import type { RunsContext } from "../runs/context.js";
import { WATCH_TICK_MS } from "../watches/checker.js";
import { TIMER_TICK_MS, timerTick } from "./timers.js";
import { TRIGGER_TICK_MS, triggerTick } from "./triggers.js";

const log = getLogger("schedules");
export const EXPIRY_TICK_MS = 60 * 60_000;

export interface Scheduler {
  start(): void;
  stop(): Promise<void>;
}

export function createScheduler(
  ctx: RunsContext,
  poke: () => void,
  watches?: { tick(): Promise<{ queued: string[] }> },
): Scheduler {
  const timers: NodeJS.Timeout[] = [];
  const running = new Set<Promise<unknown>>();
  let stopped = true;

  const every = (ms: number, name: string, job: () => Promise<boolean>) => {
    let busy = false;
    const run = () => {
      if (busy || stopped) return;
      busy = true;
      const p = job()
        .then((queued) => {
          if (queued) poke();
        })
        .catch((err: unknown) =>
          log.warn("schedule.job_failed", {
            "error.type": errorType(err),
            kind: name,
          }),
        )
        .finally(() => {
          busy = false;
          running.delete(p);
        });
      running.add(p);
    };
    const t = setInterval(run, ms);
    t.unref();
    timers.push(t);
    run();
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      every(
        TIMER_TICK_MS,
        "timer",
        async () => (await timerTick(ctx)).queued.length > 0,
      );
      every(
        TRIGGER_TICK_MS,
        "trigger",
        async () => (await triggerTick(ctx)).queued.length > 0,
      );
      if (watches)
        every(
          WATCH_TICK_MS,
          "watch",
          async () => (await watches.tick()).queued.length > 0,
        );
      every(EXPIRY_TICK_MS, "expiry", async () => {
        await expireRequests(ctx.sql);
        return false;
      });
    },
    async stop() {
      stopped = true;
      for (const t of timers) clearInterval(t);
      timers.length = 0;
      await Promise.allSettled([...running]);
    },
  };
}
