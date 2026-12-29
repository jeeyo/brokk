// The sandbox manager (Phase 7 addendum, "The sandbox manager"). Starts a
// bot's sandbox on first use, attaches its volume, makes the internal proxy
// token and the VNC password, waits until the sandbox answers, and tells
// the queue when it is ready. Every state is in the `sandboxes` table; only
// the VNC password, the calls in progress and the last renewal are kept in
// memory, and all three are lost with the process (so a restart stops every
// sandbox).

import { createHash, randomBytes } from "node:crypto";
import { errorType, getLogger, getTracer, withSpan } from "@brokk/telemetry";
import { now } from "../clock.js";
import type { SandboxConfig } from "../config.js";
import type { SandboxInstruments } from "../observe/sandbox-instruments.js";
import type { RunEventBus } from "../runs/events.js";
import { failWaiting, requeueWaiting } from "../runs/queue.js";
import { SANDBOX_TOOLS } from "../runs/origin.js";
import { iso, type Q, type Sql } from "../runs/sql.js";
import type {
  SandboxFailure,
  SandboxStatus,
  SandboxStopReason,
} from "../services.js";
import {
  BackendError,
  READY_COMMAND,
  type ExecResult,
  type SandboxBackend,
} from "./backend.js";
import { claimName, ClaimsError, type ClaimsClient } from "./claims.js";
import { ensureRow, sandboxRow, type SandboxDbRow } from "./state.js";

const log = getLogger("sandbox");

export type StartCause = "run" | "view";

/** How often `touch` renews OpenSandbox's own expiry, at most. */
export const RENEW_EVERY_MS = 10 * 60_000;
export const SCREEN_SIZE = "1280x800x24";

export interface ManagerDeps {
  sql: Sql;
  config: SandboxConfig;
  backend: SandboxBackend;
  claims: ClaimsClient;
  instruments: SandboxInstruments;
  bus?: RunEventBus | undefined;
  /** BROKK_PAUSE_AFTER_FAILURES, for runs that fail while waiting. */
  pauseAfterFailures: number;
  /** For the retry of a timer whose run failed while waiting. */
  timeZone: string;
  timerSpreadSeconds: number;
  /** Tells the worker runs were queued. */
  poke?: (() => void) | undefined;
  /** Pause between readiness checks. Default 2 000 ms. */
  readyPollMs?: number;
}

export function hashProxyToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * True for a sandbox (`sandboxes.bot_id`) that a run which goes on has used
 * or waited for. Runs of several bots go on at once: without this they would
 * take each other's sandboxes between two calls and start again and again.
 * Read from the runs themselves, so nothing has to be given back.
 */
export function neededByRun(q: Q) {
  return q`exists (
    select 1 from runs r where r.bot_id = sandboxes.bot_id
      and ((r.status in ('queued', 'running') and r.sandbox_waits > 0)
        or (r.status = 'running' and exists (
          select 1 from run_tool_calls c where c.run_id = r.id
            and c.tool = any(${[...SANDBOX_TOOLS]}::text[])))))`;
}

export class SandboxManager {
  readonly d: ManagerDeps;
  private readonly passwords = new Map<string, string>();
  private readonly using = new Map<string, number>();
  private readonly renewed = new Map<string, number>();
  private readonly starting = new Map<string, Promise<void>>();
  /** `ensureStarted` calls still deciding, before a start is in `starting`. */
  private readonly deciding = new Map<string, Set<Promise<unknown>>>();
  private readonly stopListeners = new Set<(botId: string) => void>();

  constructor(deps: ManagerDeps) {
    this.d = deps;
  }

  get config(): SandboxConfig {
    return this.d.config;
  }

  // ------------------------------------------------------------ claims

  /** Makes sure the row exists and the claim exists (409 is success). */
  async ensureClaim(botId: string): Promise<void> {
    const row = await ensureRow(this.d.sql, botId);
    // Asked first, not just created: with the namespace's storage quota
    // full (every bot's disk counts), Kubernetes refuses a create with 403
    // "exceeded quota" before it would answer 409 "already exists", so a
    // create of a claim that exists fails once the quota is reached.
    if (!(await this.d.claims.exists(row.claim_name)))
      await this.d.claims.create(row.claim_name, botId);
    if (row.claim_state !== "present") {
      await this.d.sql`
        update sandboxes set claim_state = 'present', updated_at = ${iso(now())}::timestamptz
        where id = ${row.id}`;
      log.info("sandbox.claim_created", { "bot.id": botId });
    }
  }

  /**
   * Deletes the bot's claim. `forBot`: the bot is being deleted, so the row
   * goes once the claim is gone; a failed delete keeps the row as
   * `deleting` for the sweep. Otherwise ("Delete sandbox disk") the row
   * stays with `none`, and a failed delete throws.
   */
  async deleteClaim(botId: string, forBot: boolean): Promise<void> {
    const row = await sandboxRow(this.d.sql, botId);
    if (!row) return;
    await this.d.sql`
      update sandboxes set claim_state = 'deleting', updated_at = ${iso(now())}::timestamptz
      where id = ${row.id}`;
    try {
      await this.d.claims.remove(row.claim_name);
    } catch (err) {
      log.warn("sandbox.claim_delete_failed", {
        "bot.id": botId,
        "error.type": errorType(err),
      });
      if (forBot) return;
      await this.d
        .sql`update sandboxes set claim_state = 'present' where id = ${row.id}`;
      throw err;
    }
    if (forBot) await this.d.sql`delete from sandboxes where id = ${row.id}`;
    else
      await this.d.sql`
        update sandboxes set claim_state = 'none', updated_at = ${iso(now())}::timestamptz
        where id = ${row.id}`;
    log.info("sandbox.claim_deleted", { "bot.id": botId });
  }

  /** Retries claims left `deleting`; removes a bot-less row when its claim answers 404. */
  async sweepClaims(): Promise<void> {
    const rows = await this.d.sql<
      { id: string; bot_id: string | null; claim_name: string }[]
    >`select id, bot_id, claim_name from sandboxes where claim_state = 'deleting'`;
    for (const r of rows) {
      try {
        await this.d.claims.remove(r.claim_name);
        if (!(await this.d.claims.exists(r.claim_name))) {
          if (r.bot_id === null)
            await this.d.sql`delete from sandboxes where id = ${r.id}`;
          else
            await this.d
              .sql`update sandboxes set claim_state = 'none' where id = ${r.id}`;
          log.info("sandbox.claim_deleted", {});
        }
      } catch (err) {
        log.warn("sandbox.claim_delete_failed", {
          "error.type": errorType(err),
        });
      }
    }
  }

  // ------------------------------------------------------------ in use

  beginUse(botId: string): void {
    this.using.set(botId, (this.using.get(botId) ?? 0) + 1);
  }

  endUse(botId: string): void {
    const n = (this.using.get(botId) ?? 1) - 1;
    if (n <= 0) this.using.delete(botId);
    else this.using.set(botId, n);
  }

  inUse(botId: string): boolean {
    return (this.using.get(botId) ?? 0) > 0;
  }

  vncPassword(botId: string): string | undefined {
    return this.passwords.get(botId);
  }

  /** Called with the bot id after every stop (the screen relay closes the view). */
  onStopped(listener: (botId: string) => void): () => void {
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
  }

  /**
   * Resolves once the bot's start, if any, has ended: it first waits for
   * `ensureStarted` calls still deciding (a tool call starts the sandbox
   * without waiting), then for the start they began.
   */
  async settled(botId: string): Promise<void> {
    const pending = this.deciding.get(botId);
    if (pending) await Promise.allSettled([...pending]);
    await this.starting.get(botId);
  }

  // ------------------------------------------------------------ start

  /**
   * Starts the bot's sandbox unless it is starting or ready. With every slot
   * taken it stops the idlest sandbox not in view and not in use by a call
   * or by a run that goes on; with none
   * to stop it stays stopped and records `waiting_for_slot`. Returns the
   * status after the decision; the start itself goes on in the background.
   */
  async ensureStarted(
    botId: string,
    cause: StartCause,
    depth = 0,
  ): Promise<SandboxStatus> {
    const p = this.decide(botId, cause, depth);
    let set = this.deciding.get(botId);
    if (!set) this.deciding.set(botId, (set = new Set()));
    set.add(p);
    try {
      return await p;
    } finally {
      set.delete(p);
      if (set.size === 0 && this.deciding.get(botId) === set)
        this.deciding.delete(botId);
    }
  }

  private async decide(
    botId: string,
    cause: StartCause,
    depth: number,
  ): Promise<SandboxStatus> {
    const inUse = [...this.using.keys()];
    const decision = await this.d.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext('brokk.sandbox.slots'))`;
      await ensureRow(tx, botId);
      const rows = await tx<SandboxDbRow[]>`
        select * from sandboxes where bot_id = ${botId} for update`;
      const row = rows[0] as SandboxDbRow;
      if (row.status === "starting" || row.status === "ready")
        return { kind: "as_is" as const, status: row.status };
      if (row.status === "stopping") {
        await tx`update sandboxes set waiting_for_slot = true where id = ${row.id}`;
        return { kind: "as_is" as const, status: row.status };
      }
      const [{ n } = { n: 0 }] = await tx<{ n: number }[]>`
        select count(*)::int as n from sandboxes
        where status in ('starting', 'ready') and bot_id is distinct from ${botId}`;
      if (n >= this.d.config.maxRunning) {
        const victims = await tx<{ bot_id: string }[]>`
          select bot_id from sandboxes
          where status = 'ready' and view_since is null and bot_id is not null
            and not (bot_id = any(${inUse}::uuid[]))
            and not (${neededByRun(tx)})
          order by last_used_at nulls first, ready_at limit 1`;
        const victim = victims[0]?.bot_id;
        if (!victim) {
          await tx`update sandboxes set waiting_for_slot = true where id = ${row.id}`;
          return { kind: "no_slot" as const };
        }
        return { kind: "evict" as const, victim };
      }
      const token = randomBytes(32).toString("hex");
      const password = randomBytes(16).toString("base64url");
      const at = iso(now());
      await tx`
        update sandboxes set status = 'starting', token_hash = ${hashProxyToken(token)},
          backend_id = null, started_at = ${at}::timestamptz, ready_at = null,
          stop_reason = null, failure = null, waiting_for_slot = false,
          starts = starts + 1, updated_at = ${at}::timestamptz
        where id = ${row.id}`;
      return { kind: "start" as const, token, password, rowId: row.id };
    });

    if (decision.kind === "as_is") return decision.status;
    if (decision.kind === "no_slot") return "stopped";
    if (decision.kind === "evict") {
      await this.stop(decision.victim, "slot");
      if (depth >= 2) return "stopped";
      return this.ensureStarted(botId, cause, depth + 1);
    }
    this.passwords.set(botId, decision.password);
    const p = this.start(botId, cause, decision.token, decision.rowId).finally(
      () => this.starting.delete(botId),
    );
    this.starting.set(botId, p);
    return "starting";
  }

  /** `create` outside any transaction, then readiness, then `ready`. */
  private async start(
    botId: string,
    cause: StartCause,
    token: string,
    rowId: string,
  ): Promise<void> {
    const cfg = this.d.config;
    const startedAt = now().getTime();
    const t0 = performance.now();
    log.info("sandbox.starting", { "bot.id": botId, "sandbox.cause": cause });
    let backendId: string | undefined;
    let failure: SandboxFailure | undefined;
    await withSpan(
      getTracer("sandbox"),
      "sandbox.start",
      { "sandbox.cause": cause, "bot.id": botId },
      async (span) => {
        try {
          try {
            await this.ensureClaim(botId);
            const created = await this.d.backend.create({
              botId,
              claimName: claimName(botId),
              image: cfg.image,
              env: {
                BROKK_INTERNAL_DOMAIN: cfg.internalDomain,
                BROKK_SANDBOX_INTERNAL_PROXY_URL: cfg.internalProxyUrl,
                BROKK_SANDBOX_INTERNAL_PROXY_TOKEN: token,
                BROKK_VNC_PASSWORD: this.passwords.get(botId) ?? "",
                BROKK_SCREEN_SIZE: SCREEN_SIZE,
              },
              cpu: cfg.cpu,
              memory: cfg.memory,
              timeoutSeconds: cfg.timeoutSeconds,
              readyTimeoutSeconds: cfg.startTimeoutSeconds,
            });
            backendId = created.id;
          } catch (err) {
            failure = "create_failed";
            // Why, without any text from Kubernetes: the step and its
            // HTTP status (403 is a quota or an admission policy).
            const status =
              err instanceof ClaimsError || err instanceof BackendError
                ? err.status
                : undefined;
            log.warn("sandbox.create_refused", {
              "bot.id": botId,
              "error.type":
                err instanceof ClaimsError
                  ? "claim"
                  : err instanceof BackendError
                    ? err.code
                    : errorType(err),
              ...(typeof status === "number"
                ? { "http.status_code": status }
                : {}),
            });
            throw new BackendError("create_failed");
          }
          const kept = await this.d.sql`
            update sandboxes set backend_id = ${backendId}, updated_at = ${iso(now())}::timestamptz
            where id = ${rowId} and status = 'starting' returning id`;
          if (kept.length === 0) {
            // Stopped while starting: the new sandbox goes at once.
            await this.d.backend.kill(backendId).catch(() => {});
            span.setAttribute("sandbox.status", "stopped");
            return;
          }
          failure = await this.waitReady(backendId, startedAt);
          if (failure) throw new BackendError("bad_answer");
          const at = iso(now());
          const ready = await this.d.sql`
            update sandboxes set status = 'ready', ready_at = ${at}::timestamptz,
              last_used_at = ${at}::timestamptz, updated_at = ${at}::timestamptz
            where id = ${rowId} and status = 'starting' returning id`;
          if (ready.length === 0) {
            await this.d.backend.kill(backendId).catch(() => {});
            return;
          }
          this.renewed.set(backendId, Date.now());
          const seconds = (performance.now() - t0) / 1000;
          this.d.instruments.started(cause, "ready", seconds);
          span.setAttribute("sandbox.status", "ready");
          log.info("sandbox.ready", {
            "bot.id": botId,
            "sandbox.cause": cause,
            duration_ms: Math.round(seconds * 1000),
          });
          await this.available(botId);
        } catch {
          const code = failure ?? "create_failed";
          if (backendId) await this.d.backend.kill(backendId).catch(() => {});
          const at = iso(now());
          await this.d.sql`
            update sandboxes set status = 'failed', failure = ${code}, token_hash = null,
              backend_id = null, stopped_at = ${at}::timestamptz, stop_reason = 'failed',
              updated_at = ${at}::timestamptz
            where id = ${rowId} and status = 'starting'`.catch(() => {});
          this.passwords.delete(botId);
          this.d.instruments.started(
            cause,
            "failed",
            (performance.now() - t0) / 1000,
          );
          log.warn("sandbox.start_failed", {
            "bot.id": botId,
            "error.type": code,
          });
          await failWaiting(this.d.sql, { botId }, this.d, this.d.bus).catch(
            () => {},
          );
          await this.slotFreed();
          throw new BackendError("create_failed");
        }
      },
    ).catch(() => {
      // Recorded above; a start's failure never escapes.
    });
  }

  /** Runs the helper's `ready` until it exits 0, within the start timeout counted from the start. */
  private async waitReady(
    backendId: string,
    startedAt: number,
  ): Promise<SandboxFailure | undefined> {
    const limit = this.d.config.startTimeoutSeconds * 1000;
    const pause = this.d.readyPollMs ?? 2000;
    for (;;) {
      let r: ExecResult | undefined;
      try {
        r = await this.d.backend.exec(backendId, READY_COMMAND, 15_000);
      } catch {
        r = undefined;
      }
      if (r?.exitCode === 0) return undefined;
      if (now().getTime() - startedAt >= limit)
        return r ? "not_ready" : "start_timeout";
      await new Promise((res) => setTimeout(res, pause));
      if (now().getTime() - startedAt >= limit) return "start_timeout";
    }
  }

  // ------------------------------------------------------------ stop

  /** `stopping`, kill, then `stopped` with the reason. The claim is kept. */
  async stop(botId: string, reason: SandboxStopReason): Promise<SandboxStatus> {
    const at = iso(now());
    const rows = await this.d.sql<
      { id: string; backend_id: string | null; prev: SandboxStatus }[]
    >`
      update sandboxes s set status = 'stopping', updated_at = ${at}::timestamptz
      from (select id, status as prev from sandboxes where bot_id = ${botId} for update) o
      where s.id = o.id and o.prev in ('starting', 'ready', 'failed')
      returning s.id, s.backend_id, o.prev`;
    const row = rows[0];
    if (!row) {
      const cur = await sandboxRow(this.d.sql, botId);
      return cur?.status ?? "stopped";
    }
    await withSpan(
      getTracer("sandbox"),
      "sandbox.stop",
      { "sandbox.stop_reason": reason, "bot.id": botId },
      async () => {
        if (row.backend_id) {
          await this.d.backend.kill(row.backend_id).catch((err: unknown) => {
            // OpenSandbox's own expiry removes a sandbox a kill missed.
            log.warn("sandbox.kill_failed", {
              "bot.id": botId,
              "error.type": errorType(err),
            });
          });
          this.renewed.delete(row.backend_id);
        }
        const done = iso(now());
        await this.d.sql`
          update sandboxes set status = 'stopped', token_hash = null, backend_id = null,
            stopped_at = ${done}::timestamptz, stop_reason = ${reason},
            updated_at = ${done}::timestamptz
          where id = ${row.id}`;
      },
    );
    this.passwords.delete(botId);
    if (row.prev !== "failed") this.d.instruments.stopped(reason);
    log.info("sandbox.stopped", {
      "bot.id": botId,
      "sandbox.stop_reason": reason,
    });
    for (const l of this.stopListeners) {
      try {
        l(botId);
      } catch {
        // A listener's failure never stops a stop.
      }
    }
    await this.slotFreed();
    return "stopped";
  }

  // ------------------------------------------------------------ use

  /** `last_used_at = now`, and a renewal of the sandbox system's expiry at most every 10 minutes. */
  async touch(botId: string): Promise<void> {
    const rows = await this.d.sql<{ backend_id: string | null }[]>`
      update sandboxes set last_used_at = ${iso(now())}::timestamptz
      where bot_id = ${botId} returning backend_id`;
    const id = rows[0]?.backend_id;
    if (!id) return;
    const last = this.renewed.get(id) ?? 0;
    if (Date.now() - last < RENEW_EVERY_MS) return;
    this.renewed.set(id, Date.now());
    await this.d.backend.renew(id, this.d.config.timeoutSeconds).catch(() => {
      this.renewed.delete(id);
    });
  }

  /** For a tool: the backend id when ready and not in view. */
  async target(
    botId: string,
  ): Promise<
    | { ready: true; backendId: string }
    | { ready: false; inView: boolean; status: SandboxStatus }
  > {
    const row = await sandboxRow(this.d.sql, botId);
    if (!row) return { ready: false, inView: false, status: "stopped" };
    if (row.status === "ready" && row.backend_id && row.view_since === null)
      return { ready: true, backendId: row.backend_id };
    return {
      ready: false,
      inView: row.view_since !== null,
      status: row.status,
    };
  }

  exec(
    backendId: string,
    command: string,
    timeoutMs: number,
  ): Promise<ExecResult> {
    return withSpan(getTracer("sandbox"), "sandbox.exec", {}, () =>
      this.d.backend.exec(backendId, command, timeoutMs),
    );
  }

  // ------------------------------------------------------------ waiting runs

  /** The sandbox became usable: the bot's waiting runs are queued again. */
  async available(botId: string): Promise<void> {
    const row = await sandboxRow(this.d.sql, botId);
    if (!row || row.status !== "ready" || row.view_since !== null) return;
    const ids = await requeueWaiting(this.d.sql, botId);
    if (ids.length > 0) {
      for (const id of ids)
        this.d.bus?.emit(id, { type: "status", status: "queued" });
      this.d.poke?.();
    }
  }

  /**
   * A sandbox stopped, or a run ended that needed its own: the sandboxes
   * that wait for a slot start. Their runs are queued again once the sandbox
   * is ready (available), not now: each time a run starts only to wait again
   * counts toward its limit of waits.
   */
  async slotFreed(): Promise<void> {
    try {
      const rows = await this.d.sql<{ bot_id: string; wanted: boolean }[]>`
        update sandboxes s set waiting_for_slot = false
        where s.waiting_for_slot and s.bot_id is not null
        returning s.bot_id, exists (select 1 from runs r where r.bot_id = s.bot_id
          and r.status in ('running', 'waiting_sandbox')) as wanted`;
      for (const r of rows)
        if (r.wanted) await this.ensureStarted(r.bot_id, "run");
    } catch {
      // The minute check repeats this.
    }
  }

  /**
   * The minute check: sandboxes that wait for a slot are tried again; waiting
   * runs whose sandbox is usable now are queued
   * (covers a ready that came before the run was set aside), and runs that
   * waited longer than the limit fail.
   */
  async checkWaiting(): Promise<void> {
    await this.slotFreed();
    const bots = await this.d.sql<{ bot_id: string }[]>`
      select distinct r.bot_id from runs r join sandboxes s on s.bot_id = r.bot_id
      where r.status = 'waiting_sandbox' and s.status = 'ready' and s.view_since is null`;
    for (const b of bots) await this.available(b.bot_id);
    const stuck = await this.d.sql<{ bot_id: string }[]>`
      select distinct r.bot_id from runs r left join sandboxes s on s.bot_id = r.bot_id
      where r.status = 'waiting_sandbox' and (s.id is null or s.status = 'stopped')
        and not coalesce(s.waiting_for_slot, false)`;
    // A waiting run whose sandbox is neither starting nor waiting for a slot
    // (it stopped meanwhile) is queued again, so it starts the sandbox anew.
    for (const b of stuck) {
      const ids = await requeueWaiting(this.d.sql, b.bot_id);
      if (ids.length) this.d.poke?.();
    }
    await failWaiting(
      this.d.sql,
      { waitMaxMinutes: this.d.config.waitMaxMinutes },
      this.d,
      this.d.bus,
    );
  }

  // ------------------------------------------------------------ start-up and checks

  /**
   * At brokk-core start, before the queue: every sandbox the system lists is
   * killed, every row not stopped becomes stopped with `restart`, and every
   * view flag is cleared.
   */
  async recover(): Promise<void> {
    for (const s of await this.d.backend.listOwned()) {
      await this.d.backend.kill(s.id).catch(() => {});
    }
    const at = iso(now());
    await this.d.sql`
      update sandboxes set status = 'stopped', stop_reason = 'restart', token_hash = null,
        backend_id = null, stopped_at = ${at}::timestamptz, updated_at = ${at}::timestamptz
      where status <> 'stopped'`;
    await this.d.sql`
      update sandboxes set view_since = null, view_seen_at = null where view_since is not null`;
    this.passwords.clear();
    this.using.clear();
  }

  /** Every 60 seconds: a ready sandbox the system reports gone becomes stopped with `expired`. */
  async checkGone(): Promise<void> {
    const rows = await this.d.sql<{ bot_id: string; backend_id: string }[]>`
      select bot_id, backend_id from sandboxes
      where status = 'ready' and backend_id is not null and bot_id is not null`;
    for (const r of rows) {
      let st: string;
      try {
        st = await this.d.backend.status(r.backend_id);
      } catch {
        continue;
      }
      if (st === "gone") await this.stop(r.bot_id, "expired");
    }
  }

  /** The gauges' reads. */
  async runningCounts(): Promise<{ status: string; count: number }[]> {
    return (
      await this.d.sql<{ status: string; n: number }[]>`
        select status, count(*)::int as n from sandboxes
        where status in ('starting', 'ready') group by status`
    ).map((r) => ({ status: r.status, count: r.n }));
  }

  async waitingRuns(): Promise<number> {
    const [r] = await this.d.sql<{ n: number }[]>`
      select count(*)::int as n from runs where status = 'waiting_sandbox'`;
    return r?.n ?? 0;
  }
}
