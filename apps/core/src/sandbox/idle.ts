// The idle stop and the sandbox manager's other timed checks (Phase 7
// addendum, "Idle stop", "The sandbox manager", "Volumes", "Runs that wait
// for a sandbox"):
//
//   every 60 s   stop ready sandboxes idle for BROKK_SANDBOX_IDLE_MINUTES
//                (none in view, none a run still needs)
//   every 60 s   ready sandboxes the system reports gone become `expired`
//   every 60 s   waiting runs: queue those whose sandbox is usable, fail
//                those over BROKK_SANDBOX_WAIT_MAX_MINUTES
//   every 5 min  retry claims left `deleting`
//
// The idle period does not run while remote view is open: `view_since`
// set means the sandbox is skipped, and closing the view sets
// `last_used_at` to the close time.

import { errorType, getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { iso } from "../runs/sql.js";
import { neededByRun, type SandboxManager } from "./manager.js";

const log = getLogger("sandbox");

export const CHECK_MS = 60_000;
export const CLAIM_SWEEP_MS = 5 * 60_000;

/** Stops every idle sandbox now. Returns the bots stopped. */
export async function stopIdle(manager: SandboxManager): Promise<string[]> {
  const cutoff = iso(
    new Date(now().getTime() - manager.config.idleMinutes * 60_000),
  );
  const rows = await manager.d.sql<{ bot_id: string }[]>`
    select bot_id from sandboxes
    where status = 'ready' and view_since is null and bot_id is not null
      and (last_used_at is null or last_used_at <= ${cutoff}::timestamptz)
      and not (${neededByRun(manager.d.sql)})`;
  const stopped: string[] = [];
  for (const r of rows) {
    if (manager.inUse(r.bot_id)) continue;
    await manager.stop(r.bot_id, "idle");
    stopped.push(r.bot_id);
  }
  return stopped;
}

export interface SandboxJobs {
  start(): void;
  stop(): Promise<void>;
  /** One pass of every check, for tests. */
  runOnce(withClaims?: boolean): Promise<void>;
}

export function createSandboxJobs(
  manager: SandboxManager,
  o: { checkMs?: number; claimSweepMs?: number } = {},
): SandboxJobs {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let lastSweep = 0;

  async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      log.warn("sandbox.check_failed", {
        reason: name,
        "error.type": errorType(err),
      });
    }
  }

  async function runOnce(withClaims = false): Promise<void> {
    await step("idle", () => stopIdle(manager));
    await step("gone", () => manager.checkGone());
    await step("waiting", () => manager.checkWaiting());
    if (
      withClaims ||
      Date.now() - lastSweep >= (o.claimSweepMs ?? CLAIM_SWEEP_MS)
    ) {
      lastSweep = Date.now();
      await step("claims", () => manager.sweepClaims());
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => {
        running ??= runOnce().finally(() => {
          running = undefined;
        });
      }, o.checkMs ?? CHECK_MS);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await running;
    },
    runOnce,
  };
}
