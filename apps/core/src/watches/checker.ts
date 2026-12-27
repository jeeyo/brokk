// The watch loop (Phase 13). Every 30 seconds, for each watch that is due:
//
//   1. plain code looks for what is new: events after the last one seen, or
//      a read whose result changed. Nothing new: no model is asked.
//   2. the decision model says which kind of item each new one is.
//   3. one of the watch's own kinds is a yes and waits for a run, which the
//      bot's own model then does. An unsure item starts nothing: it is handed
//      to the next run of the watch, or to the bot's next timer run. A no is
//      only recorded.
//
// The decision model runs on the CPU, so judging neither waits for a run nor
// takes the GPU from one.

import { readItems, type CapabilityDeclaration } from "@brokk/integration-api";
import type { WatchOutcome } from "@brokk/db";
import { errorType, getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import type { LineMessage } from "../integrations/line-queries.js";
import type { WatchInstruments } from "../observe/watch-instruments.js";
import { botAccount, loadMessages } from "../runs/batch.js";
import { userOfBot } from "../users/store.js";
import { insertRun } from "../runs/queue.js";
import { iso, json, num, type Q, type Sql } from "../runs/sql.js";
import { matchesFilter } from "../schedules/filter.js";
import { dailyLimitOf } from "../users/limits.js";
import type { WatchAccess } from "./access.js";
import { DecisionError, type DecisionModel } from "./decision.js";
import {
  MESSAGE_QUESTION,
  MESSAGE_REST,
  READING_QUESTION,
  READING_REST,
  hashOf,
  messageState,
  readingState,
} from "./items.js";
import { inHours, resolveInput, watchedRead } from "./source.js";
import {
  THRESHOLD,
  UNSURE_FROM,
  mayWatch,
  wakesToday,
  type WatchRow,
} from "./store.js";
import { watchTimings } from "./timing.js";

const log = getLogger("watches");

export const WATCH_TICK_MS = 30_000;
/** How long a watch waits after a check that failed. */
const FAILED_MS = 5 * 60_000;
const SCAN_BATCH = 1000;

export interface WatchCheckerDeps {
  sql: Sql;
  access: WatchAccess;
  model: DecisionModel;
  instruments: WatchInstruments;
  timeZone: string;
  ownerName?: string | undefined;
  /** The most items judged for one watch in one check; the rest wait for the next. */
  itemsPerCheck: number;
}

/** Something new to judge. */
interface Candidate {
  key: string;
  hash: string;
  /** For an event. */
  message?: LineMessage;
  /** For a read's item. */
  content?: unknown;
  /** The whole result of a read: yes wakes once, until a clear no. */
  whole?: boolean;
}

interface Found {
  candidates: Candidate[];
  /** `events`: every event up to here was looked at. */
  top?: number;
  /** A list's first look: what is already there is not new. */
  baseline?: boolean;
}

type CheckOutcome = "nothing_new" | "judged" | "failed" | "no_access";

export function outcomeOf(
  w: Pick<WatchRow, "sensitivity">,
  probability: number,
): "yes" | "unsure" | "no" {
  if (probability >= THRESHOLD[w.sensitivity]) return "yes";
  return probability >= UNSURE_FROM ? "unsure" : "no";
}

export class WatchChecker {
  private readonly d: WatchCheckerDeps;
  /** When each integration's account was last refreshed. */
  private readonly refreshed = new Map<string, number>();

  /** When a watch whose last check failed may try again. */
  private readonly notBefore = new Map<string, number>();

  constructor(deps: WatchCheckerDeps) {
    this.d = deps;
  }

  /** One pass over every watch. Answers the runs it queued. */
  async tick(): Promise<{ queued: string[] }> {
    const queued: string[] = [];
    const rows = await this.d.sql<WatchRow[]>`
      select * from watches where enabled and paused_at is null order by created_at`;
    for (const w of rows) {
      if (this.isDue(w)) {
        let outcome: CheckOutcome;
        try {
          outcome = await this.check(w);
        } catch (err) {
          outcome = "failed";
          log.warn("watch.check_failed", {
            "watch.id": w.id,
            integration: w.source.integration,
            "error.type":
              err instanceof DecisionError ? err.code : errorType(err),
          });
        }
        this.d.instruments.checked(outcome);
        if (outcome === "failed")
          this.notBefore.set(w.id, now().getTime() + FAILED_MS);
        else this.notBefore.delete(w.id);
      }
      // Also without a check: a limit may have reset, or a run ended.
      const run = await this.d.sql.begin((tx) => this.wake(tx, w.id));
      if (run) queued.push(run);
    }
    return { queued };
  }

  private dueAt(w: WatchRow): number {
    return w.last_checked_at === null
      ? new Date(w.updated_at).getTime()
      : new Date(w.last_checked_at).getTime() + w.every_minutes * 60_000;
  }

  private isDue(w: WatchRow, at = now()): boolean {
    return (
      at.getTime() >= this.dueAt(w) &&
      at.getTime() >= (this.notBefore.get(w.id) ?? 0) &&
      inHours(w.hours, at, this.d.timeZone)
    );
  }

  private async done(w: WatchRow, top?: number): Promise<void> {
    await this.d.sql`
      update watches set last_checked_at = ${iso(now())}::timestamptz,
        scan_seq = greatest(scan_seq, ${top ?? 0})
      where id = ${w.id} and updated_at = ${w.updated_at}::timestamptz`;
  }

  private async check(w: WatchRow): Promise<CheckOutcome> {
    const { source } = w;
    const d = this.d.access.names().includes(source.integration)
      ? this.d.access.declaration(source.integration)
      : undefined;
    if (!d || !(await mayWatch(this.d.sql, w.bot_id, source))) {
      await this.done(w);
      return "no_access";
    }
    const account = await botAccount(this.d.sql, w.bot_id);
    const found =
      source.kind === "events"
        ? await this.newEvents(w, d, account)
        : await this.newReadings(w, d, account);

    if (found.baseline) {
      await this.d.sql.begin(async (tx) => {
        for (const c of found.candidates) await this.record(tx, w, c, null);
      });
      await this.done(w);
      return "nothing_new";
    }
    if (found.candidates.length === 0) {
      await this.done(w, found.top);
      return "nothing_new";
    }
    const batch = found.candidates.slice(0, this.d.itemsPerCheck);
    for (const c of batch) {
      const probability = await this.judge(w, d, c);
      await this.d.sql.begin((tx) => this.record(tx, w, c, probability));
    }
    // With more left, the next pass goes on where this one stopped.
    if (batch.length === found.candidates.length) await this.done(w, found.top);
    return "judged";
  }

  // ---------------------------------------------------------------- what is new

  /** Asks the integration to fetch what arrived, for every watch on the account at once and never more often than it allows. */
  private async refresh(
    w: WatchRow,
    d: CapabilityDeclaration,
    account: string,
  ): Promise<void> {
    const read = d.watch?.refresh;
    if (!read) return;
    const key = `${d.integration} ${account}`;
    const last = this.refreshed.get(key);
    const at = now().getTime();
    const { fewestMinutes } = (await watchTimings(this.d.sql))(d.integration);
    if (last !== undefined && at - last < fewestMinutes * 60_000) return;
    this.refreshed.set(key, at);
    try {
      await this.d.access.read(
        d.integration,
        account,
        read,
        {},
        d.watch?.refreshTimeoutMs,
      );
    } catch (err) {
      // What is stored already is still looked at.
      log.warn("watch.refresh_failed", {
        "watch.id": w.id,
        integration: d.integration,
        "error.type": errorType(err),
      });
    }
  }

  private async newEvents(
    w: WatchRow,
    d: CapabilityDeclaration,
    account: string,
  ): Promise<Found> {
    if (w.source.kind !== "events") return { candidates: [] };
    const { integration, filter } = w.source;
    await this.refresh(w, d, account);
    const events = await this.d.sql<
      {
        seq: string;
        chat_id: string;
        chat_kind: string;
        from_owner: boolean;
        mentions_owner: boolean;
        kind: string;
        edit_of: string | null;
      }[]
    >`
      select seq, chat_id, chat_kind, from_owner, mentions_owner, kind, edit_of from events
      where integration = ${integration} and account = ${account} and seq > ${num(w.scan_seq)}
      order by seq limit ${SCAN_BATCH}`;
    const last = events[events.length - 1];
    if (!last) return { candidates: [] };
    const seqs = events
      .filter((e) =>
        matchesFilter(filter, {
          chatId: e.chat_id,
          chatKind: e.chat_kind,
          fromOwner: e.from_owner,
          mentionsOwner: e.mentions_owner,
          kind: e.kind,
          editOf: e.edit_of,
        }),
      )
      .map((e) => num(e.seq));
    const messages = await loadMessages(this.d.sql, seqs);
    return {
      top: num(last.seq),
      candidates: messages
        // Nothing to judge: a sticker, an unsent message, a picture (only text is judged).
        .filter((m) => (m.text ?? "").trim() !== "")
        .sort((a, b) => a.seq - b.seq)
        .map((m) => ({
          key: String(m.seq),
          hash: hashOf(m.text),
          message: m,
        })),
    };
  }

  private async newReadings(
    w: WatchRow,
    d: CapabilityDeclaration,
    account: string,
  ): Promise<Found> {
    if (w.source.kind !== "read") return { candidates: [] };
    const read = watchedRead(d, w.source.read);
    if (!read) return { candidates: [] };
    const result = await this.d.access.read(
      w.source.integration,
      account,
      read.name,
      resolveInput(read.input, w.source.input, now(), this.d.timeZone),
    );
    const items = readItems(read, result);
    const seen = new Map(
      (
        await this.d.sql<{ key: string; hash: string }[]>`
          select key, hash from watch_items where watch_id = ${w.id}`
      ).map((r) => [r.key, r.hash]),
    );
    const candidates = items
      .map((i) => ({
        // Hashed: an entry without its key fields is named by its content.
        key: i.key === "" ? "" : hashOf(i.key),
        hash: hashOf(i.content),
        content: i.content,
        whole: i.key === "",
      }))
      .filter((c) => seen.get(c.key) !== c.hash);
    return {
      candidates,
      baseline:
        w.last_checked_at === null &&
        candidates.length > 0 &&
        candidates.every((c) => !c.whole) &&
        seen.size === 0,
    };
  }

  // ---------------------------------------------------------------- judging

  private async judge(
    w: WatchRow,
    d: CapabilityDeclaration,
    c: Candidate,
  ): Promise<number | null> {
    const state = c.message
      ? messageState(c.message, {
          // As the bot's own prompt names them, so that the choices match.
          owner:
            (await userOfBot(this.d.sql, w.bot_id))?.displayName ??
            this.d.ownerName ??
            "the owner",
          names: w.owner_names,
        })
      : readingState(
          d.title,
          w.source.kind === "read" ? w.source.read : "",
          c.content,
        );
    const start = performance.now();
    try {
      return await this.d.model.ask(state, {
        instructions: c.message ? MESSAGE_QUESTION : READING_QUESTION,
        wake: w.choices,
        rest: c.message ? MESSAGE_REST : READING_REST,
      });
    } catch (err) {
      // An item the model refuses would stop the watch for good.
      if (err instanceof DecisionError && err.code === "refused") return null;
      throw err;
    } finally {
      this.d.instruments.asked(performance.now() - start);
    }
  }

  /** Stores one judgement. `null`: not judged, so unsure (or, at a list's first look, the baseline). */
  private async record(
    q: Q,
    w: WatchRow,
    c: Candidate,
    probability: number | null,
  ): Promise<void> {
    // Edited, deleted or started again meanwhile: this judgement is of the old watch.
    const same = await q`
      select 1 from watches
      where id = ${w.id} and updated_at = ${w.updated_at}::timestamptz for update`;
    if (same.length === 0) return;
    const baseline =
      probability === null &&
      !c.message &&
      !c.whole &&
      w.last_checked_at === null;
    const outcome: WatchOutcome = baseline
      ? "baseline"
      : probability === null
        ? "unsure"
        : outcomeOf(w, probability);
    const before = c.whole
      ? (
          await q<{ fired: boolean; pending: boolean }[]>`
            select fired, pending from watch_items where watch_id = ${w.id} and key = ${c.key}`
        )[0]
      : undefined;
    // A whole reading stays true for hours: only its turn to yes counts.
    const fired =
      c.whole === true &&
      outcome !== "no" &&
      (outcome === "yes" || before?.fired === true);
    const pending = before?.fired
      ? outcome !== "no" && before.pending
      : outcome === "yes" || outcome === "unsure";
    await q`
      insert into watch_items (watch_id, key, hash, event_seq, content, outcome, probability,
        fired, pending, judged_at)
      values (${w.id}, ${c.key}, ${c.hash}, ${c.message?.seq ?? null},
        ${c.message ? null : json(c.content ?? null)}::jsonb, ${outcome}, ${probability},
        ${fired}, ${pending}, ${iso(now())}::timestamptz)
      on conflict (watch_id, key) do update set hash = excluded.hash, content = excluded.content,
        outcome = excluded.outcome, probability = excluded.probability, fired = excluded.fired,
        pending = excluded.pending, judged_at = excluded.judged_at,
        run_id = case when excluded.pending then null else watch_items.run_id end`;
    if (c.message)
      await q`
        update watches set scan_seq = greatest(scan_seq, ${c.message.seq}) where id = ${w.id}`;
    if (outcome !== "baseline") this.d.instruments.judged(outcome);
  }

  // ---------------------------------------------------------------- waking the bot

  /** Queues a run when a yes waits, none is on its way, and no limit is reached. */
  private async wake(q: Q, watchId: string): Promise<string | undefined> {
    const rows = await q<WatchRow[]>`
      select * from watches w where id = ${watchId} and enabled and paused_at is null
        and exists (select 1 from watch_items i where i.watch_id = w.id and i.pending and i.outcome = 'yes')
        and not exists (select 1 from runs r where r.watch_id = w.id
          and r.status in ('queued', 'running', 'waiting_sandbox'))
      for update of w`;
    const w = rows[0];
    if (!w) return undefined;
    // Outside its hours, or without access, what waits goes on waiting.
    if (!inHours(w.hours, now(), this.d.timeZone)) return undefined;
    if (!(await mayWatch(q, w.bot_id, w.source))) return undefined;
    if ((await wakesToday(q, w.id, this.d.timeZone)) >= w.max_wakes_per_day)
      return undefined;
    if ((await dailyLimitOf(q, w.bot_id)).reached) return undefined;
    return insertRun(q, {
      botId: w.bot_id,
      origin: "watch",
      watchId: w.id,
      instruction: w.instruction,
    });
  }
}
