// Stores events in the order they arrived. An insert that fails (the
// database is unreachable) is retried every 5 seconds while later events
// wait in memory, up to 10,000; past that the process must exit, so that the
// sync position is never saved past events that are not stored.

import type { LineEvent } from "./line-client.js";
import { errorType, getLogger } from "@brokk/telemetry";

const log = getLogger("store");

/** The events of one LINE operation (none for operations brokk ignores). */
export interface PendingOperation {
  events: LineEvent[];
  /** The operation's revision in LINE's stream, if it has one. */
  revision: bigint | null;
  /** Called once every event of this operation is stored. */
  onStored?: () => void;
}

export interface EventWriterOptions {
  insert(event: LineEvent): Promise<void>;
  /** Called after each operation is stored, in order. */
  onStored(op: PendingOperation): void;
  /** Called once when more than maxHeld events wait. */
  onOverflow(): void;
  retryMs?: number;
  maxHeld?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class EventWriter {
  readonly #queue: PendingOperation[] = [];
  /** Events of the head operation already stored. */
  #headDone = 0;
  #held = 0;
  #running = false;
  #stopped = false;
  #overflowed = false;
  #idleWaiters: (() => void)[] = [];
  readonly #retryMs: number;
  readonly #maxHeld: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: EventWriterOptions) {
    this.#retryMs = options.retryMs ?? 5_000;
    this.#maxHeld = options.maxHeld ?? 10_000;
    this.#sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Events waiting to be stored. */
  get held(): number {
    return this.#held;
  }

  push(op: PendingOperation): void {
    if (this.#stopped) return;
    this.#queue.push(op);
    this.#held += op.events.length;
    if (this.#held > this.#maxHeld && !this.#overflowed) {
      this.#overflowed = true;
      log.error("line.store_overflow", { count: this.#held });
      this.options.onOverflow();
    }
    if (!this.#running) void this.#run();
  }

  /** Resolves when nothing waits. */
  idle(): Promise<void> {
    if (this.#queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  stop(): void {
    this.#stopped = true;
  }

  async #run(): Promise<void> {
    this.#running = true;
    try {
      while (this.#queue.length > 0 && !this.#stopped) {
        const head = this.#queue[0];
        if (!head) break;
        const event = head.events[this.#headDone];
        if (event) {
          try {
            await this.options.insert(event);
            this.#headDone++;
            this.#held--;
          } catch (err) {
            log.warn("line.insert_failed", {
              "error.type": errorType(err),
              count: this.#held,
            });
            await this.#sleep(this.#retryMs);
          }
          continue;
        }
        this.#queue.shift();
        this.#headDone = 0;
        try {
          this.options.onStored(head);
          head.onStored?.();
        } catch (err) {
          log.error("line.after_store_failed", {
            "error.type": errorType(err),
          });
        }
      }
    } finally {
      this.#running = false;
      if (this.#queue.length === 0) {
        const waiters = this.#idleWaiters;
        this.#idleWaiters = [];
        for (const w of waiters) w();
      }
    }
  }
}
