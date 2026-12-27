// The run worker (addendum, "The run worker"). Starts every queued run at
// once, beside those already going (queue.ts); every call to OpenCode goes
// through harness/client.ts.

import { userOfBot } from "../users/store.js";
import { getLogger, getTracer, context } from "@brokk/telemetry";
import { now } from "../clock.js";
import { HarnessError, type HarnessClient } from "../harness/client.js";
import {
  hashToken,
  newToken,
  type ToolServer,
} from "../harness/tool-server.js";
import {
  endRunSpan,
  startSessionSpan,
  traceparentOf,
  withRunSpan,
} from "../observe/run-trace.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { buildStamp } from "../outputs/coverage-stamp.js";
import { insertFeedPost } from "../outputs/feed.js";
import { applyRunOutcome } from "../schedules/quarantine.js";
import type { RunFailure, RunStatus } from "../services.js";
import { handOver, type GivenWatch } from "../watches/handover.js";
import {
  buildTimerBatch,
  freezeTriggerBatch,
  frozenBatch,
  moveMarks,
  type GivenBatch,
} from "./batch.js";
import {
  backlog,
  dueConversations,
  HARD_FACTOR,
  isDue,
  waitForAgent,
  writeCheckpoint,
} from "./checkpoint.js";
import type { RunsContext } from "./context.js";
import { ReplyStream } from "./reply-stream.js";
import {
  checkpointSummary,
  conversationMarkdown,
  importTurns,
  ownerHistory,
} from "./conversation.js";
import { AGENT_FOR_ORIGIN } from "./origin.js";
import {
  buildPrompt,
  ownerMessagePart,
  memoryIndexPart,
  setupPart,
  skillsPart,
} from "./prompt.js";
import { skills as skillCatalog } from "../skills/catalog.js";
import {
  cancelRun,
  failWaiting,
  interruptedRuns,
  markWaiting,
  queueOwnerRun,
  runRow,
  takeNext,
  type RunRow,
} from "./queue.js";
import { writeRecord } from "./record.js";
import { iso, type Q } from "./sql.js";
import { addPostTurn, addReplyTurn, addTurn, STOPPED_LINE } from "./turns.js";
import { pushBotMessage } from "../push/bot-message.js";

const log = getLogger("runs");

/** The tool time of a run's current attempt, for run.session's model_ms. */
async function toolMsOf(q: Q, runId: string): Promise<number> {
  const rows = await q<{ ms: string | number | null }[]>`
    select coalesce(sum(duration_ms), 0) as ms from run_tool_calls where run_id = ${runId}`;
  return Number(rows[0]?.ms ?? 0);
}

export const SWEEP_MS = 5 * 60_000;
/** How often the worker looks for due checkpoints; also after each run. */
const COMPACT_CHECK_MS = 60_000;
/** A failed background checkpoint is not tried again before this. */
const COMPACT_RETRY_MS = 10 * 60_000;
const INTERRUPT_WAIT_MS = 10_000;
/**
 * How long an owner run waits for OpenCode's event stream to open before
 * its prompt. Past it the prompt goes anyway, and the reply comes through
 * the message list (ReplyStream).
 */
export const FOLLOW_CONNECT_MS = 2_000;

/** Resolves after `ms`, without keeping the process up. */
const pause = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms).unref?.());

/** Phase 7: a sandbox tool answered `sandbox_not_ready`; the run is set aside, not failed. */
class SandboxWait extends Error {
  constructor() {
    super("sandbox_wait");
    this.name = "SandboxWait";
  }
}

/** A planned stop of a run with a failure code. */
class RunStop extends Error {
  readonly failure: RunFailure;
  constructor(failure: RunFailure) {
    super(failure);
    this.name = "RunStop";
    this.failure = failure;
  }
}

export interface WorkerDeps extends RunsContext {
  harness: HarnessClient;
  toolServer: Pick<
    ToolServer,
    "addCheckpointToken" | "removeCheckpointToken" | "setCheckpointSession"
  >;
  /** How often the worker looks at the queue when nothing wakes it. Default 1 000 ms. */
  pollMs?: number;
  /** How often owner replies are read while streaming. Default 1 000 ms. */
  streamMs?: number;
}

interface Session {
  token?: string;
  directory?: string;
  mcpAdded: boolean;
  sessionId?: string;
  /** Aborts when the owner stops the run. */
  stop: AbortSignal;
  /** The last owner turn (seq) the session was given. */
  givenSeq?: number;
  /** Messages the owner sent while the session went on, as given to it. */
  steers: string[];
  /** The reply as the owner sees it grow. */
  reply?: ReplyStream;
}

function harnessFailure(err: unknown): RunFailure {
  if (err instanceof RunStop) return err.failure;
  if (err instanceof HarnessError) {
    if (err.code === "refused") return "workspace_refused";
    if (err.code === "too_large") return "too_large";
    return "harness_unavailable";
  }
  return "harness_unavailable";
}

export class RunWorker {
  private readonly d: WorkerDeps;
  private stopped = true;
  private loopDone: Promise<void> | undefined;
  private lastSweep = 0;
  private wake: (() => void) | undefined;
  /** Asked to look again while it was not waiting. */
  private poked = false;
  /** The runs going on now. */
  private readonly active = new Set<Promise<void>>();
  /** The look for a due checkpoint, and the writing of it, going on now. */
  private background: Promise<void> | undefined;
  /** Stops the background checkpoint being written, if any. */
  private compacting: AbortController | undefined;
  /** When the worker next looks for due checkpoints (Date.now()). */
  private nextCompact = 0;
  /** Conversations whose background checkpoint failed: not before this time. */
  private readonly compactAfter = new Map<string, number>();

  constructor(deps: WorkerDeps) {
    this.d = deps;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loopDone = this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await this.loopDone;
    this.compacting?.abort();
    await Promise.all([...this.active, this.background]);
  }

  /** Asks the worker to look at the queue now. */
  poke(): void {
    this.poked = true;
    this.wake?.();
  }

  private async loop(): Promise<void> {
    await this.recover().catch(() => {});
    while (!this.stopped) {
      this.poked = false;
      try {
        // Only with nothing going on: a session just made is not in the
        // database yet, and a sweep would take it for a leftover.
        if (
          this.active.size === 0 &&
          !this.background &&
          Date.now() - this.lastSweep >= SWEEP_MS
        )
          await this.sweep();
        for (;;) {
          const run = this.stopped ? undefined : await this.next();
          if (!run) break;
          this.launch(run);
        }
        this.compactSoon();
      } catch {
        // The database was away; tried again below.
      }
      if (!this.stopped && !this.poked) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, this.d.pollMs ?? 1000);
          this.wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        this.wake = undefined;
      }
    }
  }

  private next(): Promise<RunRow | undefined> {
    return takeNext(this.d.sql, (skipped) => {
      this.d.instruments.timerSkipped();
      this.d.bus.emit(skipped.id, { type: "status", status: "skipped" });
      this.d.bus.emit(skipped.id, { type: "done" });
    });
  }

  /** Runs it beside the others. */
  private launch(run: RunRow): void {
    const p = this.execute(run)
      .catch(() => this.crashed(run.id).catch(() => {}))
      .finally(() => {
        this.active.delete(p);
        // It may have left a checkpoint due, or its timer's next run waiting.
        this.nextCompact = 0;
        this.poke();
      });
    this.active.add(p);
  }

  /** A run whose end could not be stored must not stay `running`: its timer or watch would wait for it. */
  private async crashed(runId: string): Promise<void> {
    const run = await runRow(this.d.sql, runId);
    if (run?.status !== "running") return;
    await this.giveUp(run, "session_failed");
    this.d.bus.emit(runId, { type: "status", status: "failed" });
    this.d.bus.emit(runId, { type: "done" });
  }

  /** Looks for a due checkpoint beside the runs, one at a time. */
  private compactSoon(): void {
    if (this.stopped || this.background || Date.now() < this.nextCompact)
      return;
    this.nextCompact = Date.now() + COMPACT_CHECK_MS;
    this.background = this.compact()
      .then(
        (wrote) => {
          if (wrote) this.nextCompact = 0;
        },
        () => {},
      )
      .finally(() => {
        this.background = undefined;
        this.poke();
      });
  }

  /**
   * Takes the next queued run and waits until it ends. Returns false when
   * there was none. For tests; the loop does not wait.
   */
  async tick(): Promise<boolean> {
    const run = await this.next();
    if (!run) return false;
    await this.execute(run);
    return true;
  }

  /**
   * Writes one due checkpoint in the background, so that no reply waits for
   * it. A message that comes meanwhile is answered beside it, from the turns
   * themselves. Returns false when none was due.
   */
  async compact(): Promise<boolean> {
    const stop = new AbortController();
    this.compacting = stop;
    try {
      const due = (await dueConversations(this.d.sql, this.d.config)).find(
        (c) => (this.compactAfter.get(c.id) ?? 0) <= Date.now(),
      );
      if (!due) return false;
      const outcome = await writeCheckpoint(
        this.checkpointDeps(),
        due.id,
        null,
        due.bot_id,
        stop.signal,
      );
      if (outcome === "failed")
        this.compactAfter.set(due.id, Date.now() + COMPACT_RETRY_MS);
      else this.compactAfter.delete(due.id);
      return true;
    } finally {
      this.compacting = undefined;
    }
  }

  /** On start: `running` runs from an earlier process fail with interrupted_by_restart and are cleaned up. */
  async recover(): Promise<void> {
    for (const run of await interruptedRuns(this.d.sql))
      await this.giveUp(run, "interrupted_by_restart");
  }

  /** Fails a run nothing works on any more, and cleans up after it. */
  private async giveUp(run: RunRow, failure: RunFailure): Promise<void> {
    await this.d.sql`
      update runs set status = 'failed', failure = ${failure},
        ended_at = ${iso(now())}::timestamptz, token_hash = null, session_id = null
      where id = ${run.id} and status = 'running'`;
    if (run.session_id) {
      await this.d.harness
        .removeSession(run.session_id)
        .catch(() => this.cleanupFailed("session"));
    }
    await this.d.harness
      .removeDirectory(run.id)
      .catch(() => this.cleanupFailed("directory"));
    await applyRunOutcome(
      this.d.sql,
      run,
      "failed",
      failure,
      this.d.config.pauseAfterFailures,
    );
    log.warn("run.ended", {
      "run.id": run.id,
      "run.origin": run.origin,
      "run.status": "failed",
      "run.failure": failure,
    });
  }

  /** Removes OpenCode sessions and session directories that belong to no running run. */
  async sweep(): Promise<void> {
    this.lastSweep = Date.now();
    const running = await this.d.sql<
      { id: string; session_id: string | null }[]
    >`
      select id, session_id from runs where status = 'running'`;
    const sessions = new Set(
      running.flatMap((r) => (r.session_id ? [r.session_id] : [])),
    );
    const runs = new Set(running.map((r) => r.id));
    try {
      for (const s of await this.d.harness.listSessions()) {
        if (!sessions.has(s))
          await this.d.harness
            .removeSession(s)
            .catch(() => this.cleanupFailed("sweep_session"));
      }
      for (const dir of await this.d.harness.listDirectories()) {
        if (!runs.has(dir))
          await this.d.harness
            .removeDirectory(dir)
            .catch(() => this.cleanupFailed("sweep_directory"));
      }
      this.d.instruments.harnessUp(true);
    } catch {
      this.d.instruments.harnessUp(false);
    }
  }

  private cleanupFailed(step: string): void {
    this.d.instruments.cleanupFailure(step);
    log.warn("harness.cleanup_failed", { "error.type": step });
  }

  /** Steps 2 to 19 for one run already marked `running`. */
  async execute(run: RunRow): Promise<void> {
    // observe/run-trace.ts: a later attempt of a run that waited for its
    // sandbox is a child of the first attempt's `run` span (one trace).
    await this.attempt(run, getTracer("runs"));
  }

  private async attempt(
    run: RunRow,
    tracer: ReturnType<typeof getTracer>,
  ): Promise<void> {
    await withRunSpan(tracer, run, async (span, waitMs) => {
      const traceId = span.spanContext().traceId;
      await this.d.sql`
          update runs set trace_id = ${traceId},
            trace_parent = coalesce(trace_parent, ${traceparentOf(span)})
          where id = ${run.id}`;
      this.d.bus.setContext(run.id, context.active());
      this.d.instruments.queueWait(run.origin, waitMs);
      this.d.bus.emit(run.id, { type: "status", status: "running" });
      log.info("run.started", {
        "run.id": run.id,
        "run.origin": run.origin,
        wait_ms: waitMs,
      });

      const stop = new AbortController();
      const offStop = this.d.bus.onControl(run.id, (c) => {
        if (c === "stop") stop.abort();
      });
      if (this.d.bus.stopRequested(run.id)) stop.abort();
      const s: Session = { mcpAdded: false, stop: stop.signal, steers: [] };
      // Phase 7: a sandbox tool's mark interrupts the session at once.
      const wait = new AbortController();
      const offWait = this.d.bus.onSandboxWait(run.id, () => wait.abort());
      let failure: RunFailure | null = null;
      let output: string | null = null;
      let madeAfterOutput: string[] = [];
      let tokens: {
        input: number;
        output: number;
        reasoning: number;
      } | null = null;
      let sessionMs: number | null = null;
      let prompt: string | null = null;
      const startedAt = now();
      try {
        ({ output, madeAfterOutput, tokens, sessionMs, prompt } =
          await this.session(run, s, wait.signal));
      } catch (err) {
        failure = stop.signal.aborted ? "cancelled" : harnessFailure(err);
        if (err instanceof SandboxWait || wait.signal.aborted) {
          // Set aside below; not a harness failure.
        } else if (err instanceof RunStopWith) {
          ({ output, madeAfterOutput, tokens, sessionMs, prompt } = err);
        }
        // A stopped answer keeps what the owner saw of it: OpenCode's
        // message list may not hold the text it was writing.
        if (failure === "cancelled") output = s.reply?.text.trim() || output;
        if (failure === "harness_unavailable" && !wait.signal.aborted)
          this.d.instruments.harnessUp(false);
        if (err instanceof RunStop && err.failure === "deadline")
          this.d.instruments.deadlineStop(run.origin);
        if (failure === "workspace_refused") {
          log.warn("harness.workspace_refused", { "run.id": run.id });
        }
      }
      offWait();
      offStop();

      if (wait.signal.aborted && failure !== "cancelled") {
        // The next attempt is a new session with a new reply.
        this.d.bus.clearText(run.id);
        await this.cleanup(run, s);
        await this.setAside(run, span);
        // Stopped while it was being set aside. The next attempt, if there
        // already is one, sees the request itself.
        if (this.d.bus.stopRequested(run.id)) await this.cancelWaiting(run.id);
        this.d.bus.setContext(run.id, undefined);
        return;
      }

      let modelMs: number | null = null;
      try {
        ({ modelMs } = await writeRecord(this.d.sql, run.id, {
          prompt,
          output,
          tokens,
          sessionMs,
        }));
      } catch {
        // The run row may be gone (deleted bot).
      }

      await this.cleanup(run, s);
      const status: RunStatus =
        failure === "cancelled"
          ? "cancelled"
          : failure
            ? "failed"
            : "succeeded";
      await this.finish(
        run,
        status,
        failure,
        output,
        madeAfterOutput,
        s.givenSeq,
      );
      this.d.bus.clearStop(run.id);

      const fresh = await runRow(this.d.sql, run.id);
      this.d.instruments.runEnded({
        origin: run.origin,
        outcome: status,
        durationMs: now().getTime() - startedAt.getTime(),
        modelMs,
        tokensIn: tokens?.input ?? null,
        tokensOut: tokens?.output ?? null,
        messages: fresh?.message_count ?? 0,
      });
      log.info("run.ended", {
        "run.id": run.id,
        "run.origin": run.origin,
        "run.status": status,
        ...(failure ? { "run.failure": failure } : {}),
        ...(tokens
          ? { tokens_in: tokens.input, tokens_out: tokens.output }
          : {}),
        messages: fresh?.message_count ?? 0,
      });
      endRunSpan(span, {
        status,
        failure,
        messages: fresh?.message_count ?? 0,
        tokensIn: tokens?.input ?? null,
        tokensOut: tokens?.output ?? null,
        waits: run.sandbox_waits,
      });
      this.d.bus.setContext(run.id, undefined);
      this.d.bus.emit(run.id, { type: "status", status });
      this.d.bus.emit(run.id, { type: "done" });
      // Its sandbox may be taken now, if another bot waits for one.
      await this.d.sandbox?.slotFreed();
    });
  }

  private async cancelWaiting(runId: string): Promise<void> {
    try {
      await this.d.sql.begin((tx) => cancelRun(tx, runId));
    } catch {
      return; // It ended, or runs again.
    }
    this.d.bus.clearStop(runId);
    this.d.bus.emit(runId, { type: "status", status: "cancelled" });
    this.d.bus.emit(runId, { type: "done" });
  }

  /**
   * Phase 7, "Runs that wait for a sandbox", step 3: after clean-up, the run
   * waits instead of ending; at the limit of waits it fails with
   * `sandbox_unavailable`.
   */
  private async setAside(
    run: RunRow,
    span: { setAttribute(k: string, v: string | number): void },
  ): Promise<void> {
    const d = this.d;
    const waits = await d.sql.begin((tx) => markWaiting(tx, run.id));
    span.setAttribute("run.status", "waiting_sandbox");
    span.setAttribute("waits", waits);
    log.info("run.sandbox_wait", {
      "run.id": run.id,
      "run.origin": run.origin,
      waits,
    });
    const max = d.sandbox?.config.maxWaits ?? 3;
    if (waits >= max || !d.sandbox) {
      await failWaiting(
        d.sql,
        { runId: run.id },
        d.config.pauseAfterFailures,
        d.bus,
      );
      return;
    }
    d.bus.emit(run.id, { type: "status", status: "waiting_sandbox" });
    // A start that already ended: fail now, or queue again now.
    const rows = await d.sql<
      { status: string; view_since: string | null }[]
    >`select status, view_since from sandboxes where bot_id = ${run.bot_id}`;
    const sb = rows[0];
    if (sb?.status === "failed")
      await failWaiting(
        d.sql,
        { botId: run.bot_id },
        d.config.pauseAfterFailures,
        d.bus,
      );
    else if (sb?.status === "ready" && sb.view_since === null)
      await d.sandbox.available(run.bot_id);
  }

  /** Steps 3 to 15. Throws RunStop or HarnessError for a failure. */
  private async session(
    run: RunRow,
    s: Session,
    waitSignal?: AbortSignal,
  ): Promise<{
    output: string | null;
    madeAfterOutput: string[];
    tokens: { input: number; output: number; reasoning: number } | null;
    sessionMs: number;
    prompt: string;
  }> {
    const d = this.d;
    const cfg = d.config;
    const bots = await d.sql<{ name: string; instructions: string }[]>`
      select name, instructions from bots where id = ${run.bot_id}`;
    const bot = bots[0];
    if (!bot) throw new RunStop("session_failed");
    const limits = {
      messageLimit: cfg.messageLimit,
      lateMinutes: cfg.lateArrivalMinutes,
    };

    // 3. The batch.
    let batches: GivenBatch[] = [];
    // Phase 7: a run that waited keeps the batch its first attempt froze.
    const frozen =
      run.sandbox_waits > 0
        ? await frozenBatch(d.sql, run.id, limits)
        : undefined;
    if (frozen) {
      batches = frozen;
    } else if (run.origin === "timer" && run.timer_id) {
      // LINE is read only when asked: first fetch what arrived (no-op
      // without LINE, or when another run checked in just now).
      await d.line?.checkInFor(run.bot_id);
      batches = await d.sql.begin((tx) =>
        buildTimerBatch(
          tx,
          {
            ...run,
            timer_id: run.timer_id as string,
            started_at: run.started_at as string,
          },
          limits,
        ),
      );
    } else if (run.origin === "trigger" && run.batch_id) {
      batches = await d.sql.begin((tx) =>
        freezeTriggerBatch(
          tx,
          { id: run.id, batch_id: run.batch_id as string },
          limits,
        ),
      );
    }
    // Phase 13: a watch run's items; a timer run also gets what its bot's
    // watches were unsure about.
    let watch: GivenWatch | undefined;
    if (run.origin === "watch" || run.origin === "timer") {
      const handed = await d.sql.begin((tx) => handOver(tx, run, limits));
      watch = handed.given;
      if (run.origin === "watch") batches = handed.batches;
    }

    // 4. Checkpoints are written in the background (compact). Only when the
    // turns are far past the set length does the owner wait for one.
    let history: Awaited<ReturnType<typeof ownerHistory>> | undefined;
    if (run.origin === "owner" && run.conversation_id) {
      // The turns before this run's own turn.
      history = await ownerHistory(d.sql, run.conversation_id, run.turn_id);
      const ownSeq = history.current?.seq;
      const b = await backlog(d.sql, run.conversation_id, ownSeq);
      if (isDue(b, cfg, HARD_FACTOR)) {
        const outcome = await writeCheckpoint(
          this.checkpointDeps(),
          run.conversation_id,
          run.id,
          run.bot_id,
          s.stop,
          ownSeq,
        );
        if (outcome === "stopped") throw new RunStop("cancelled");
        if (outcome === "failed") throw new RunStop("checkpoint_failed");
        history = await ownerHistory(d.sql, run.conversation_id, run.turn_id);
      }
    }

    s.givenSeq = (history?.added.at(-1) ?? history?.current)?.seq;
    if (s.stop.aborted) throw new RunStop("cancelled");

    // 5. The run token.
    s.token = newToken();
    await d.sql`update runs set token_hash = ${hashToken(s.token)} where id = ${run.id}`;

    // 6 to 9. Directory, MCP server, agent, check.
    const agent = AGENT_FOR_ORIGIN[run.origin];
    let conversationText: string | undefined;
    if (history && run.conversation_id) {
      const conv = await d.sql<{ title: string | null }[]>`
        select title from conversations where id = ${run.conversation_id}`;
      conversationText = conversationMarkdown(
        conv[0]?.title ?? null,
        history.all,
        cfg.timeZone,
      );
    }
    s.directory = await d.harness.createDirectory(run.id, conversationText);
    await d.harness.addMcp(s.directory, s.token);
    s.mcpAdded = true;
    try {
      await waitForAgent(d.harness, s.directory, agent);
    } catch (err) {
      if (err instanceof HarnessError) throw err;
      throw new RunStop("harness_unavailable");
    }
    await d.harness.checkDirectory(run.id);
    d.instruments.harnessUp(true);

    // 10. The prompt and its size.
    const others =
      run.origin === "owner"
        ? (
            await d.sql<
              { name: string }[]
            >`select name from bots where id <> ${run.bot_id}
              and user_id = (select user_id from bots where id = ${run.bot_id})
              order by name`
          ).map((b) => b.name)
        : [];
    const memoryIndex = await memoryIndexPart(d.sql, run.bot_id, cfg);
    const skillsText = await skillsPart(d.sql, run.bot_id, skillCatalog());
    const setup =
      run.origin === "owner"
        ? await setupPart(d.sql, run.bot_id, {
            timeZone: cfg.timeZone,
            integrations: d.integrations(),
          })
        : undefined;
    const prompt = buildPrompt({
      botName: bot.name,
      origin: run.origin,
      at: now(),
      timeZone: cfg.timeZone,
      instructions: bot.instructions,
      instruction: run.instruction,
      otherBots: others,
      batches,
      ...(watch ? { watch } : {}),
      ...(history?.current
        ? {
            ownerMessage: [history.current, ...history.added]
              .map((t) => t.text ?? "")
              .join("\n\n"),
          }
        : {}),
      lateMinutes: cfg.lateArrivalMinutes,
      memoryIndex,
      ...(setup !== undefined ? { setup } : {}),
      ...(skillsText !== undefined ? { skills: skillsText } : {}),
      // Phase 11: the bot's user's name; the deployment's owner name is the
      // first admin's, kept for when the users row has none.
      ownerName: (await displayNameOfBot(d.sql, run.bot_id)) ?? cfg.ownerName,
    });
    const imported = history ? importTurns(history.earlier) : [];
    // Phase 9: an empty checkpoint (the owner started fresh) gives no summary.
    const summary = history?.checkpoint?.text
      ? checkpointSummary(history.checkpoint)
      : null;
    const size =
      prompt.length +
      imported.reduce((n, t) => n + t.text.length, 0) +
      (summary?.length ?? 0);
    await d.sql`update runs set prompt = ${prompt} where id = ${run.id}`;
    if (size > cfg.sessionMaxChars) throw new RunStop("too_large");

    // 11. The session.
    s.sessionId =
      history && (imported.length > 0 || summary !== null)
        ? await d.harness.importSession({
            agent,
            directory: s.directory,
            title: "brokk run",
            summary,
            turns: imported,
          })
        : await d.harness.createSession({
            agent,
            directory: s.directory,
            title: "brokk run",
          });
    const deadlineAt = new Date(now().getTime() + cfg.deadlineSeconds * 1000);
    await d.sql`
      update runs set session_id = ${s.sessionId}, deadline_at = ${iso(deadlineAt)}::timestamptz
      where id = ${run.id}`;

    // 12 to 14. Prompt, wait for idle or the deadline.
    // observe/run-trace.ts: tool calls are children of run.session.
    const t0 = performance.now();
    const session = startSessionSpan(getTracer("runs"), d.bus, run.id, agent);
    let ok: boolean;
    try {
      ok = await session.run(async () => {
        const sid = s.sessionId as string;
        // An owner reply streams to the chat; nobody watches other origins.
        const reply =
          run.origin === "owner"
            ? new ReplyStream(d.bus, run.id, () => {
                // A run that waited for its sandbox has been read before.
                if (run.sandbox_waits === 0)
                  d.instruments.firstText(
                    Math.max(
                      0,
                      now().getTime() - new Date(run.queued_at).getTime(),
                    ),
                  );
              })
            : undefined;
        if (reply) s.reply = reply;
        const stopFollow = new AbortController();
        const followed = reply
          ? d.harness.followText(sid, (t) => reply.piece(t), stopFollow.signal)
          : undefined;
        try {
          // Subscribed before the prompt, so its first pieces are not missed.
          if (followed)
            await Promise.race([followed.connected, pause(FOLLOW_CONNECT_MS)]);
          if (s.stop.aborted) throw new RunStop("cancelled");
          await d.harness.prompt(sid, prompt);
          return await this.converse(
            run,
            s,
            sid,
            AbortSignal.any([
              AbortSignal.timeout(cfg.deadlineSeconds * 1000),
              s.stop,
              ...(waitSignal ? [waitSignal] : []),
            ]),
            reply,
          );
        } finally {
          stopFollow.abort();
          await followed?.ended;
        }
      });
    } catch (err) {
      session.fail(err);
      throw err;
    }
    const sessionMs = Math.round(performance.now() - t0);
    if (waitSignal?.aborted && !s.stop.aborted) {
      session.end({ durationMs: sessionMs, outcome: "interrupted" });
      throw new SandboxWait();
    }

    // 15. Output and tokens.
    let result: Awaited<ReturnType<HarnessClient["result"]>>;
    try {
      result = await d.harness.result(s.sessionId, prompt);
    } catch (err) {
      session.fail(err);
      throw err;
    }
    session.end({
      durationMs: sessionMs,
      toolMs: await toolMsOf(d.sql, run.id).catch(() => undefined),
      tokensIn: result.tokens?.input ?? null,
      tokensOut: result.tokens?.output ?? null,
      outcome:
        !ok && s.stop.aborted
          ? "interrupted"
          : ok && result.outcome !== "failed"
            ? "ok"
            : "error",
    });
    // The record holds everything the session was given.
    const given = [prompt, ...s.steers].join("\n\n");
    if (!ok)
      throw new RunStopWith(
        s.stop.aborted ? "cancelled" : "deadline",
        result.output,
        result.madeAfterOutput,
        result.tokens,
        sessionMs,
        given,
      );
    if (result.outcome === "failed") {
      throw new RunStopWith(
        "session_failed",
        result.output,
        result.madeAfterOutput,
        result.tokens,
        sessionMs,
        given,
      );
    }
    return {
      output: result.output,
      madeAfterOutput: result.madeAfterOutput,
      tokens: result.tokens,
      sessionMs,
      prompt: given,
    };
  }

  /**
   * Waits until the session has answered the prompt and every message the
   * owner sent meanwhile. False when `stopSignal` ended it first. A message
   * that comes after the last look stays for finish(), which queues a run.
   */
  private async converse(
    run: RunRow,
    s: Session,
    sessionId: string,
    stopSignal: AbortSignal,
    reply?: ReplyStream,
  ): Promise<boolean> {
    let open = true;
    let chain = Promise.resolve();
    // One at a time, in the order they were written.
    const give = () =>
      (chain = chain.then(async () => {
        if (run.origin !== "owner" || !run.conversation_id) return;
        try {
          const turns = await this.d.sql<{ seq: number; text: string }[]>`
            select seq, coalesce(text, '') as text from conversation_turns
            where conversation_id = ${run.conversation_id} and role = 'owner'
              and seq > ${s.givenSeq ?? Number.MAX_SAFE_INTEGER}::bigint
            order by seq`;
          for (const t of turns) {
            if (!open || stopSignal.aborted) return;
            const text = ownerMessagePart(t.text);
            await this.d.harness.steer(sessionId, text);
            s.givenSeq = t.seq;
            s.steers.push(text);
          }
        } catch {
          // Tried again at the next message or when the session is idle.
        }
      }));
    const off = this.d.bus.onControl(run.id, (c) => {
      if (c === "steer") void give();
    });
    try {
      // What was written since the prompt was built.
      void give();
      for (;;) {
        const before = s.givenSeq;
        if (!(await this.waitIdle(sessionId, stopSignal, reply))) return false;
        await give();
        if (s.givenSeq === before) return true;
      }
    } finally {
      open = false;
      off();
      await chain;
    }
  }

  /**
   * Waits for idle, reading an owner reply's text from the message list
   * meanwhile (the event stream's safety net); when `stopSignal` aborts (the
   * deadline, a stop, a sandbox wait) interrupts and returns false.
   */
  private async waitIdle(
    sessionId: string,
    stopSignal: AbortSignal,
    reply?: ReplyStream,
  ): Promise<boolean> {
    let streaming = reply !== undefined;
    const stream = async () => {
      while (streaming) {
        await new Promise((r) => setTimeout(r, this.d.streamMs ?? 1000));
        if (!streaming) break;
        try {
          reply?.read(await this.d.harness.currentText(sessionId));
        } catch {
          // A failed read only delays the stream.
        }
      }
    };
    const streamer = streaming ? stream() : Promise.resolve();
    try {
      await this.d.harness.waitIdle(sessionId, stopSignal);
      return true;
    } catch (err) {
      if (!stopSignal.aborted) throw err;
      await this.d.harness.interrupt(sessionId).catch(() => {});
      await this.d.harness
        .waitIdle(sessionId, AbortSignal.timeout(INTERRUPT_WAIT_MS))
        .catch(() => {});
      return false;
    } finally {
      streaming = false;
      await streamer;
    }
  }

  private checkpointDeps() {
    return {
      sql: this.d.sql,
      config: this.d.config,
      harness: this.d.harness,
      toolServer: this.d.toolServer,
      instruments: this.d.instruments,
    };
  }

  /** Step 18: every clean-up step, each even if an earlier one failed. */
  private async cleanup(run: RunRow, s: Session): Promise<void> {
    const h = this.d.harness;
    await this.d
      .sql`update runs set token_hash = null where id = ${run.id}`.catch(() =>
      this.cleanupFailed("token"),
    );
    if (s.sessionId)
      await h
        .removeSession(s.sessionId)
        .catch(() => this.cleanupFailed("session"));
    if (s.mcpAdded && s.directory)
      await h.removeMcp(s.directory).catch(() => this.cleanupFailed("mcp"));
    if (s.directory)
      await h
        .removeDirectory(run.id)
        .catch(() => this.cleanupFailed("directory"));
    await this.d
      .sql`update runs set session_id = null where id = ${run.id}`.catch(
      () => {},
    );
  }

  /** Steps 17 and 19: status, origin outputs, marks, pausing. */
  private async finish(
    run: RunRow,
    status: RunStatus,
    failure: RunFailure | null,
    output: string | null,
    madeAfterOutput: readonly string[],
    givenSeq?: number,
  ): Promise<void> {
    const d = this.d;
    let botMessage: string | null = null;
    await d.sql.begin(async (tx) => {
      // The conversation first, as a new message does (create-services.ts,
      // addTurn): it comes before this and is seen here, or after the end.
      let late: { id: string } | undefined;
      if (run.origin === "owner" && run.conversation_id) {
        await tx`select 1 from conversations where id = ${run.conversation_id} for update`;
        [late] = await tx<{ id: string }[]>`
          select id from conversation_turns
          where conversation_id = ${run.conversation_id} and role = 'owner'
            and seq > coalesce(${givenSeq ?? null}::int,
              (select seq from conversation_turns where id = ${run.turn_id}))
          order by seq limit 1`;
      }
      await tx`
        update runs set status = ${status}, failure = ${failure}, ended_at = ${iso(now())}::timestamptz
        where id = ${run.id}`;
      if (status === "succeeded" && run.origin === "timer" && run.timer_id) {
        await moveMarks(tx, run.id, run.timer_id);
      }
      await applyRunOutcome(
        tx,
        run,
        status,
        failure,
        d.config.pauseAfterFailures,
      );
      if (run.origin === "owner" && run.conversation_id && output) {
        const turn = await addReplyTurn(
          tx,
          run.conversation_id,
          { text: output, runId: run.id },
          madeAfterOutput,
          givenSeq,
        );
        // No push for an answer its owner has just stopped.
        if (turn && status !== "cancelled") botMessage = output;
      }
      if (run.origin === "owner" && run.conversation_id) {
        if (status === "cancelled")
          await addTurn(tx, run.conversation_id, {
            role: "mark",
            text: STOPPED_LINE,
            runId: run.id,
          });
        else if (late)
          // Written too late for this run: the next one answers it.
          await queueOwnerRun(tx, {
            botId: run.bot_id,
            conversationId: run.conversation_id,
            turnId: late.id,
          });
      }
      if (
        run.origin === "handed_task" &&
        run.handoff_request_id &&
        output &&
        status === "succeeded"
      ) {
        await this.handOffResult(tx, run, output);
        botMessage = output;
      }
    });
    // A push for the bot's new message, once it has committed.
    if (botMessage !== null)
      await pushBotMessage(d.sql, d.push, run.bot_id, botMessage);
  }

  /** A hand-off's result: a feed post on the receiving bot and a note in the first bot's conversation. */
  private async handOffResult(
    q: Q,
    run: RunRow,
    output: string,
  ): Promise<void> {
    // The heartbeats are read on the caller's `q`: a transaction must not
    // wait on the pool (see tools/integration-read.ts).
    const coverage = await buildStamp(q, run.id, {
      heartbeats: dbHeartbeatReader(q as never),
      timeZone: this.d.config.timeZone,
    });
    const text = output.slice(0, 20_000);
    const postId = await insertFeedPost(q, {
      botId: run.bot_id,
      runId: run.id,
      text,
      coverage,
      handoffRequestId: run.handoff_request_id,
    });
    // Phase 9: shown in the receiving bot's conversation too.
    await addPostTurn(q, run.bot_id, {
      text,
      runId: run.id,
      feedPostId: postId,
    });
    const req = await q<{ conversation_id: string | null }[]>`
      select conversation_id from requests where id = ${run.handoff_request_id}`;
    const conv = req[0]?.conversation_id;
    if (conv)
      await addTurn(q, conv, { role: "note", text: output, runId: run.id });
  }
}

/** A failure that still carries what the session produced, for the record. */
class RunStopWith extends RunStop {
  constructor(
    failure: RunFailure,
    readonly output: string | null,
    readonly madeAfterOutput: string[],
    readonly tokens: {
      input: number;
      output: number;
      reasoning: number;
    } | null,
    readonly sessionMs: number,
    readonly prompt: string,
  ) {
    super(failure);
  }
}

async function displayNameOfBot(
  sql: Parameters<typeof userOfBot>[0],
  botId: string,
): Promise<string | undefined> {
  return (await userOfBot(sql, botId))?.displayName;
}
