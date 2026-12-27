// Pushes from server code, with no model (Phase 6 addendum, "System
// pushes"): a job every 60 seconds.
//
// - Disconnect: an event source's ongoing disconnected period whose start
//   is at least BROKK_PUSH_DISCONNECT_MINUTES ago sends one push to that
//   account's user, once per period (mark
//   `disconnect:<integration>:<account>:<start ISO>`). Phase 11: every
//   account that has had a heartbeat in the last day is looked at.
// - Pause: every paused timer and trigger sends one push per pause (mark
//   `pause:<timer|trigger>:<id>:<paused_at ISO>`).
// - Marks older than 30 days are deleted.
//
// It polls the tables Phase 3 already writes, so the pause and connection
// code are not changed. A mark is inserted before the push is sent: one
// stretch sends one push however often the job runs, after a restart too.

import { getLogger, getTracer } from "@brokk/telemetry";
import { now } from "../clock.js";
import {
  disconnectedPeriods,
  type HeartbeatReader,
} from "../integrations/connection.js";
import type { Q } from "../runs/sql.js";
import {
  claimMark,
  deleteOldMarks,
  disconnectMark,
  pauseMark,
} from "./marks.js";
import { disconnectPush, pausePush } from "./messages.js";
import type { PushMessage, PushSender } from "./send.js";

const log = getLogger("push");

export const SYSTEM_PUSH_INTERVAL_MS = 60_000;
const LOOKBACK_MS = 86_400_000;

export interface SystemPushDeps {
  sql: Q;
  heartbeats: HeartbeatReader;
  /** The event-source integrations switched on. */
  eventSources: () => readonly string[];
  sender: PushSender;
  disconnectMinutes: number;
}

/** A push and the user whose browsers get it. */
export interface DuePush {
  message: PushMessage;
  userId: string;
}

/** The pushes one pass decided to send, after their marks were inserted. */
export async function systemPushesDue(d: SystemPushDeps): Promise<DuePush[]> {
  const at = now();
  const due: DuePush[] = [];
  const since = at.getTime() - LOOKBACK_MS;
  for (const integration of d.eventSources()) {
    const latest = await d.heartbeats.latestPerAccount(integration, at);
    for (const [account, last] of latest) {
      // Longer gone than the lookback: signed out long ago, already pushed.
      if (last.getTime() < since) continue;
      const periods = await disconnectedPeriods(
        d.heartbeats,
        integration,
        account,
        new Date(since),
        at,
      );
      for (const p of periods) {
        if (!p.ongoing || p.neverConnected) continue;
        if (at.getTime() - p.from.getTime() < d.disconnectMinutes * 60_000)
          continue;
        if (
          await claimMark(d.sql, disconnectMark(integration, account, p.from))
        )
          due.push({ message: disconnectPush(), userId: account });
      }
    }
  }
  const paused = await d.sql<
    {
      kind: "timer" | "trigger" | "watch";
      id: string;
      bot_id: string;
      bot_name: string;
      user_id: string;
      label: string;
      paused_at: string;
    }[]
  >`
    select 'timer' as kind, t.id, t.bot_id, b.name as bot_name, b.user_id, t.label, t.paused_at
    from timers t join bots b on b.id = t.bot_id where t.paused_at is not null
    union all
    select 'trigger', g.id, g.bot_id, b.name, b.user_id, g.label, g.paused_at
    from triggers g join bots b on b.id = g.bot_id where g.paused_at is not null
    union all
    select 'watch', w.id, w.bot_id, b.name, b.user_id, w.label, w.paused_at
    from watches w join bots b on b.id = w.bot_id where w.paused_at is not null`;
  for (const p of paused) {
    const key = pauseMark(p.kind, p.id, new Date(p.paused_at));
    if (await claimMark(d.sql, key)) {
      due.push({
        message: pausePush({
          kind: p.kind,
          id: p.id,
          botId: p.bot_id,
          botName: p.bot_name,
          label: p.label,
        }),
        userId: p.user_id,
      });
    }
  }
  await deleteOldMarks(d.sql);
  return due;
}

/** One pass: finds what is due and sends it. Answers the pushes sent. */
export async function runSystemPushes(d: SystemPushDeps): Promise<number> {
  const due = await systemPushesDue(d);
  if (due.length === 0) return 0;
  const span = getTracer("push").startSpan("push.system", {
    attributes: { count: due.length },
  });
  try {
    for (const { message, userId } of due) {
      await d.sender.sendToAll(message, userId);
      log.info("push.system_sent", { "push.kind": message.kind });
    }
  } finally {
    span.end();
  }
  return due.length;
}

export interface SystemPushJob {
  start(): void;
  stop(): Promise<void>;
}

export function createSystemPushJob(d: SystemPushDeps): SystemPushJob {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> | undefined;
  const tick = () => {
    if (running) return;
    running = runSystemPushes(d)
      .catch((err: unknown) => {
        log.warn("push.system_failed", {
          "error.type": err instanceof Error ? err.name : "unknown",
        });
      })
      .finally(() => {
        running = undefined;
      });
  };
  return {
    start() {
      timer = setInterval(tick, SYSTEM_PUSH_INTERVAL_MS);
      tick();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
