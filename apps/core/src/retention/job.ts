// The retention job (Phase 8 addendum, "The retention job"; design G11).
// Always on in brokk-core.
//
// A check every 10 minutes. A pass runs when the platform time is past
// BROKK_RETENTION_TIME and `platform_state.retention_last_day` is not
// today's date in the platform time zone. A pass that finishes every step
// writes today's date; a pass with a failed step leaves it, so the next
// check tries again. Each step is safe to repeat.
//
// cutoff = now - BROKK_RETENTION_DAYS days. Steps, in order, each in
// batches of BROKK_RETENTION_BATCH rows per statement, each batch its own
// short transaction:
//
//   events      delete events stored before the cutoff (batch_events cascade)
//   purge       each integration declaring `purge: true`: purge(before), the
//               UTC date of the cutoff
//   runs        empty instruction, prompt, output and tool arguments/results
//               of runs that ended (or were queued) before the cutoff
//   requests    empty before, after and source of requests made before it
//   heartbeats  delete heartbeats before the cutoff
//
// Nothing else is touched: feed posts, alerts, views, memory pages,
// conversations, wrong marks, calendar items and sandboxes stay.
//
// Telemetry: a `retention.run` span with one `retention.step` child per
// step; logs retention.started, retention.step_done, retention.step_failed,
// retention.finished; metrics in observe/retention-instruments.ts.

import {
  SpanStatusCode,
  errorType,
  getLogger,
  getTracer,
} from "@brokk/telemetry";
import { now } from "../clock.js";
import type { RetentionConfig } from "../config.js";
import { asDate } from "../integrations/dates.js";
import {
  retentionInstruments,
  type RetentionInstruments,
} from "../observe/retention-instruments.js";
import { localParts } from "../schedules/time.js";
import type { Q, Sql } from "../runs/sql.js";

const log = getLogger("retention");

export const RETENTION_CHECK_MS = 10 * 60_000;
export const RETENTION_LAST_DAY_KEY = "retention_last_day";
export const RETENTION_STEPS = [
  "events",
  "purge",
  "runs",
  "requests",
  "watch_items", // Phase 13
  "heartbeats",
] as const;
export type RetentionStep = (typeof RETENTION_STEPS)[number];

/** An integration that keeps files: `purge(before)` deletes days before `before` (YYYY-MM-DD, UTC). */
export interface Purger {
  name: string;
  purge(before: string): Promise<unknown>;
}

export interface RetentionDeps {
  sql: Sql;
  config: RetentionConfig;
  /** The platform time zone (BROKK_TIME_ZONE). */
  timeZone: string;
  /** The switched-on integrations whose declaration has `purge: true`. */
  purgers: () => readonly Purger[];
  instruments?: RetentionInstruments;
}

export type PassOutcome = "done" | "failed";

export interface PassResult {
  outcome: PassOutcome;
  /** Rows (or, for purge, integrations) each finished step handled. */
  counts: Partial<Record<RetentionStep, number>>;
  failed?: RetentionStep;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The date at `at` in `tz`, YYYY-MM-DD. */
export function platformDay(at: Date, tz: string): string {
  const p = localParts(at, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** True when the platform time is at or past `time` (HH:MM) and today's pass has not finished. */
export function isDue(
  at: Date,
  tz: string,
  time: string,
  lastDay: string | undefined,
): boolean {
  const p = localParts(at, tz);
  if (`${pad(p.hour)}:${pad(p.minute)}` < time) return false;
  return lastDay !== platformDay(at, tz);
}

export function cutoffOf(at: Date, days: number): Date {
  return new Date(at.getTime() - days * 86_400_000);
}

/** The last finished day and when it was written, if any. */
export async function readLastDay(
  sql: Q,
): Promise<{ day: string; at: Date } | undefined> {
  const rows = await sql<{ value: unknown; updated_at: string }[]>`
    select value, updated_at from platform_state where key = ${RETENTION_LAST_DAY_KEY}`;
  const row = rows[0];
  if (!row || typeof row.value !== "string") return undefined;
  return { day: row.value, at: asDate(row.updated_at) };
}

async function writeLastDay(sql: Q, day: string, at: Date): Promise<void> {
  await sql`
    insert into platform_state (key, value, updated_at)
    values (${RETENTION_LAST_DAY_KEY}, ${JSON.stringify(day)}::jsonb, ${at.toISOString()}::timestamptz)
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`;
}

/** Repeats `batch` until it handles fewer than `size` rows; answers the total. */
async function repeat(
  size: number,
  batch: () => Promise<number>,
): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await batch();
    total += n;
    if (n < size) return total;
  }
}

async function stepEvents(d: RetentionDeps, cutoff: string): Promise<number> {
  const size = d.config.batch;
  return repeat(size, async () => {
    const r = await d.sql`
      delete from events where seq in (
        select seq from events where stored_at < ${cutoff}::timestamptz
        order by seq limit ${size})`;
    return r.count;
  });
}

async function stepPurge(d: RetentionDeps, cutoffAt: Date): Promise<number> {
  const before = cutoffAt.toISOString().slice(0, 10);
  let n = 0;
  // An unreachable integration fails the step (and so the pass).
  for (const p of d.purgers()) {
    await p.purge(before);
    n += 1;
  }
  return n;
}

async function stepRuns(d: RetentionDeps, cutoff: string): Promise<number> {
  const size = d.config.batch;
  return repeat(size, () =>
    d.sql.begin(async (tx) => {
      const ids = (
        await tx<{ id: string }[]>`
          select id from runs
          where content_emptied_at is null
            and coalesce(ended_at, queued_at) < ${cutoff}::timestamptz
          order by id limit ${size}`
      ).map((r) => r.id);
      if (ids.length === 0) return 0;
      await tx`
        update run_tool_calls set arguments = null, result = null
        where run_id = any(${ids}::uuid[])`;
      await tx`
        update runs set instruction = null, prompt = null, output = null,
          content_emptied_at = ${now().toISOString()}::timestamptz
        where id = any(${ids}::uuid[])`;
      return ids.length;
    }),
  );
}

/**
 * Phase 13: the content of a read's items; an event's text is the event's.
 * The row stays, so that a reading or list entry that has not changed since
 * is still known and not judged as new.
 */
async function stepWatchItems(
  d: RetentionDeps,
  cutoff: string,
): Promise<number> {
  const size = d.config.batch;
  return repeat(size, async () => {
    const r = await d.sql`
      update watch_items set content = null, pending = false where id in (
        select id from watch_items
        where content is not null and judged_at < ${cutoff}::timestamptz limit ${size})`;
    return r.count;
  });
}

async function stepRequests(d: RetentionDeps, cutoff: string): Promise<number> {
  const size = d.config.batch;
  return repeat(size, async () => {
    const r = await d.sql`
      update requests set before = null, after = null, source = null,
        content_emptied_at = ${now().toISOString()}::timestamptz
      where id in (
        select id from requests
        where content_emptied_at is null and created_at < ${cutoff}::timestamptz
        limit ${size})`;
    return r.count;
  });
}

async function stepHeartbeats(
  d: RetentionDeps,
  cutoff: string,
): Promise<number> {
  const size = d.config.batch;
  return repeat(size, async () => {
    const r = await d.sql`
      delete from heartbeats where id in (
        select id from heartbeats where at < ${cutoff}::timestamptz limit ${size})`;
    return r.count;
  });
}

/** One pass over every step, due or not. Writes today's date when every step finished. */
export async function runRetention(d: RetentionDeps): Promise<PassResult> {
  const instruments = d.instruments ?? retentionInstruments();
  const tracer = getTracer("retention");
  const started = now();
  const cutoffAt = cutoffOf(started, d.config.days);
  const cutoff = cutoffAt.toISOString();
  const steps: Record<RetentionStep, () => Promise<number>> = {
    events: () => stepEvents(d, cutoff),
    purge: () => stepPurge(d, cutoffAt),
    runs: () => stepRuns(d, cutoff),
    requests: () => stepRequests(d, cutoff),
    watch_items: () => stepWatchItems(d, cutoff),
    heartbeats: () => stepHeartbeats(d, cutoff),
  };

  return tracer.startActiveSpan("retention.run", async (span) => {
    log.info("retention.started");
    const result: PassResult = { outcome: "done", counts: {} };
    try {
      for (const step of RETENTION_STEPS) {
        const ok = await tracer.startActiveSpan(
          "retention.step",
          { attributes: { "retention.step": step } },
          async (child) => {
            try {
              const count = await steps[step]();
              child.setAttribute("count", count);
              child.setAttribute("outcome", "ok");
              result.counts[step] = count;
              if (step !== "purge") instruments.rows(step, count);
              log.info("retention.step_done", {
                "retention.step": step,
                count,
              });
              return true;
            } catch (err) {
              child.setAttribute("outcome", "error");
              child.setAttribute("error.type", errorType(err));
              child.setStatus({ code: SpanStatusCode.ERROR });
              log.warn("retention.step_failed", {
                "retention.step": step,
                "error.type": errorType(err),
              });
              return false;
            } finally {
              child.end();
            }
          },
        );
        if (!ok) {
          result.outcome = "failed";
          result.failed = step;
          break;
        }
      }
      if (result.outcome === "done") {
        const finished = now();
        await writeLastDay(d.sql, platformDay(started, d.timeZone), finished);
        instruments.succeededAt(finished);
      }
    } catch (err) {
      // Writing the date failed: the next check runs the pass again.
      result.outcome = "failed";
      span.setAttribute("error.type", errorType(err));
    } finally {
      instruments.passed(result.outcome);
      span.setAttribute("outcome", result.outcome);
      if (result.outcome === "failed")
        span.setStatus({ code: SpanStatusCode.ERROR });
      log.info("retention.finished", { outcome: result.outcome });
      span.end();
    }
    return result;
  });
}

/** One check: runs a pass when one is due. Answers "skipped" otherwise. */
export async function checkRetention(
  d: RetentionDeps,
): Promise<PassOutcome | "skipped"> {
  const last = await readLastDay(d.sql);
  if (!isDue(now(), d.timeZone, d.config.time, last?.day)) return "skipped";
  return (await runRetention(d)).outcome;
}

export interface RetentionJob {
  start(): void;
  stop(): Promise<void>;
  /** One check now (tests; the timer calls it every 10 minutes). */
  check(): Promise<PassOutcome | "skipped">;
}

export function createRetentionJob(d: RetentionDeps): RetentionJob {
  const instruments = d.instruments ?? retentionInstruments();
  const deps = { ...d, instruments };
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<PassOutcome | "skipped"> | undefined;
  const check = (): Promise<PassOutcome | "skipped"> => {
    running ??= checkRetention(deps).finally(() => {
      running = undefined;
    });
    return running;
  };
  const tick = () => {
    check().catch((err: unknown) => {
      log.warn("retention.check_failed", { "error.type": errorType(err) });
    });
  };
  return {
    start() {
      // The gauge shows the last finished pass from before a restart.
      readLastDay(d.sql)
        .then((last) => {
          if (last) instruments.succeededAt(last.at);
        })
        .catch(() => undefined);
      timer = setInterval(tick, RETENTION_CHECK_MS);
      timer.unref?.();
      tick();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await running?.catch(() => undefined);
    },
    check,
  };
}
