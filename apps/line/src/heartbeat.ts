// Liveness and the heartbeat. Every 60 seconds a heartbeat row is written
// for `line` if, and only if, the listener is running and LINE sent a push
// ping or an operation in the last 60 seconds (addendum, "Heartbeat"; the
// signal is finding L11's, to be confirmed by check C1). The row uses the
// database's time.
//
// In check-in mode nothing arrives between check-ins, so a heartbeat means
// "logged in, and the last check-in worked": a later check-in fetches
// everything since the previous one, so no stretch is missed.

import { errorType, getLogger, getTracer, withSpan } from "@brokk/telemetry";
import type { Counter } from "@brokk/telemetry";

const log = getLogger("heartbeat");

export const HEARTBEAT_INTERVAL_MS = 60_000;
export const EXCHANGE_WINDOW_MS = 60_000;

/** LINEJS logs each push ping it receives with this in the log type. */
export function isPingLogType(type: string): boolean {
  return type.includes("receives ping frame");
}

/** Tracks whether the session is listening and when LINE last sent anything. */
export class Liveness {
  #listening = false;
  /** Check-in mode: null before the first check-in, then its outcome. */
  #checkIn: boolean | null | undefined = undefined;
  #lastExchange: number | null = null;
  #pingSeen = false;

  constructor(private readonly now: () => number = Date.now) {}

  get listening(): boolean {
    return this.#listening;
  }

  setListening(on: boolean): void {
    this.#listening = on;
  }

  /**
   * Check-in mode on, for a new session (heartbeats while logged in and
   * check-ins work). An earlier session's failed check-in is forgotten: it
   * would hold back the heartbeats of a login that works.
   */
  setCheckInMode(): void {
    this.#checkIn = null;
  }

  get checkInMode(): boolean {
    return this.#checkIn !== undefined;
  }

  /** A check-in finished (ok) or failed. */
  noteCheckIn(ok: boolean): void {
    this.#checkIn = ok;
    if (ok) this.noteExchange();
  }

  /** A push ping or an operation arrived. */
  noteExchange(): void {
    this.#lastExchange = this.now();
  }

  /** Feeds a LINEJS log type (never its data). */
  noteLogType(type: string): void {
    if (isPingLogType(type)) {
      this.#pingSeen = true;
      this.noteExchange();
    }
  }

  /**
   * True when this session has shown LINE's pings, and then nothing at all
   * arrived for `stallMs`: the push stream is up but no longer receiving.
   * Without a ping seen first, quiet hours cannot be told from a stall, so
   * it never reports one.
   */
  stalled(stallMs: number): boolean {
    return (
      this.#listening &&
      this.#pingSeen &&
      this.#lastExchange !== null &&
      this.now() - this.#lastExchange > stallMs
    );
  }

  get lastExchangeAt(): Date | null {
    return this.#lastExchange === null ? null : new Date(this.#lastExchange);
  }

  /** Listening, and LINE sent a ping or operation within the window. */
  receiving(): boolean {
    if (this.#checkIn !== undefined)
      return this.#listening && this.#checkIn !== false;
    return (
      this.#listening &&
      this.#lastExchange !== null &&
      this.now() - this.#lastExchange <= EXCHANGE_WINDOW_MS
    );
  }

  lastExchangeAgeSeconds(): number | undefined {
    return this.#lastExchange === null
      ? undefined
      : Math.max(0, (this.now() - this.#lastExchange) / 1000);
  }
}

export type HeartbeatOutcome = "written" | "skipped" | "failed";

export interface HeartbeatOptions {
  liveness: Liveness;
  /** Inserts one heartbeat row for `line` at the database's now(). */
  insert(): Promise<void>;
  counter?: Counter;
  intervalMs?: number;
}

export class Heartbeat {
  #timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: HeartbeatOptions) {}

  /** One timer tick. */
  async tick(): Promise<HeartbeatOutcome> {
    const tracer = getTracer("brokk-line");
    const outcome = await withSpan(
      tracer,
      "line.heartbeat",
      {},
      async (span) => {
        if (!this.options.liveness.receiving()) {
          span.setAttribute("outcome", "skipped");
          return "skipped" as const;
        }
        try {
          await this.options.insert();
          return "written" as const;
        } catch (err) {
          log.warn("line.heartbeat_failed", { "error.type": errorType(err) });
          return "failed" as const;
        }
      },
    );
    this.options.counter?.add(1, { outcome });
    return outcome;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(
      () => void this.tick(),
      this.options.intervalMs ?? HEARTBEAT_INTERVAL_MS,
    );
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}
