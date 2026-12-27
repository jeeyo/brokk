// Receives LINE's talk operations, maps them to events and stores them
// (addendum, "Listener"):
//
// *   SEND_MESSAGE / RECEIVE_MESSAGE: one event; for an image the row goes
//     in first with its media_ref, then the download starts.
// *   EDIT_MESSAGE / NOTIFIED_EDIT_MESSAGE: a separate edit event.
// *   NOTIFIED_DESTROY_MESSAGE (and DESTROY_MESSAGE): an unsend marker.
// *   A message that cannot be decrypted (or mapped): an `unreadable` event,
//     counted and logged. Nothing that arrives is dropped without a trace.
// *   The sync position is set from sync.json before listening, and saved
//     only once every event before it is stored.
// *   When the stream ends or fails, run() returns and main.ts exits with
//     code 1, so Kubernetes restarts the process from the saved token and
//     position (finding L7).
//
// Only the type of LINEJS's log entries is read, never their data.

import type { LineEvent } from "./line-client.js";
import {
  errorType,
  getLogger,
  getTracer,
  type Counter,
  type Histogram,
  type Span,
} from "@brokk/telemetry";
import type { Liveness } from "./heartbeat.js";
import {
  operationRevision,
  timeOf,
  type LineMessage,
  type LineSession,
  type RawOperation,
  type SyncData,
} from "./line-client.js";
import {
  editEvent,
  messageEvent,
  operationKind,
  unreadableEvent,
  unsendEvent,
  type NameLookup,
} from "./mapping.js";
import type { EventWriter, PendingOperation } from "./store.js";

const log = getLogger("listener");

export type ListenEnd = "ended" | "failed" | "stalled" | "stopped";

/** No ping or operation for this long, after pings were seen: a stall. */
export const STALL_MS = 15 * 60_000;

export interface ListenerOptions {
  session: LineSession;
  writer: EventWriter;
  names: NameLookup;
  liveness: Liveness;
  /** Saves the sync position (sync.json). */
  saveSync(data: SyncData): Promise<void>;
  /** Starts an image download once its row is stored. */
  downloadImage(mediaRef: string, message: LineMessage): void;
  now?: () => Date;
  eventsReceived?: Counter;
  storeDelay?: Histogram;
  stallMs?: number;
  /** How often the stall check runs. Default one minute. */
  stallCheckMs?: number;
}

interface Snapshot {
  revision: bigint;
  data: SyncData;
}

export class Listener {
  readonly #now: () => Date;
  #storedRevision: bigint;
  #snapshots: Snapshot[] = [];
  #saving: Promise<void> = Promise.resolve();
  #lastSaved: bigint | null = null;
  /** Messages that arrived but could not be read, since start. */
  unreadable = 0;

  constructor(private readonly options: ListenerOptions) {
    this.#now = options.now ?? (() => new Date());
    this.#storedRevision = options.session.getSyncData().talk.revision;
  }

  /**
   * Sets LINEJS's sync position (from sync.json, if any) and subscribes to
   * its changes and log types. Call once, before run().
   */
  prepare(saved: SyncData | undefined): void {
    const { session, liveness } = this.options;
    if (saved) {
      session.setSyncData(saved);
      this.#storedRevision = saved.talk.revision;
    }
    session.onSyncData((data) => {
      this.#snapshots.push({ revision: data.talk.revision, data });
      this.#saveEligible();
    });
    session.onLogType((type) => liveness.noteLogType(type));
  }

  /** Called by the writer after each operation is stored, in order. */
  operationStored(op: PendingOperation): void {
    if (op.revision !== null && op.revision > this.#storedRevision) {
      this.#storedRevision = op.revision;
    }
    this.#saveEligible();
  }

  /** Saves the newest sync position whose operations are all stored. */
  #saveEligible(): void {
    let pick: Snapshot | undefined;
    let i = 0;
    for (const s of this.#snapshots) {
      if (s.revision > this.#storedRevision) break;
      i++;
      pick = s;
    }
    if (!pick) return;
    this.#snapshots = this.#snapshots.slice(i);
    const data = pick.data;
    this.#saving = this.#saving
      .then(() => this.options.saveSync(data))
      .then(() => {
        this.#lastSaved = data.talk.revision;
      })
      .catch((err: unknown) =>
        log.error("line.sync_save_failed", { "error.type": errorType(err) }),
      );
  }

  /** Resolves when every event handed to the writer so far is stored. */
  idle(): Promise<void> {
    return this.options.writer.idle();
  }

  /** Waits for sync-position writes started so far. */
  async flushSync(): Promise<void> {
    this.#saveEligible();
    await this.#saving;
  }

  /** The revision last written to sync.json, for tests. */
  get savedRevision(): bigint | null {
    return this.#lastSaved;
  }

  /** Listens until the stream ends, fails, or the signal stops it. */
  async run(signal: AbortSignal): Promise<ListenEnd> {
    const { liveness } = this.options;
    // A stream that stays open but delivers nothing (LINEJS's push loop can
    // stop without closing it) is ended here, so the process restarts
    // instead of staying up receiving nothing.
    const inner = new AbortController();
    const onAbort = () => inner.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let stalled = false;
    const watchdog = setInterval(() => {
      if (liveness.stalled(this.options.stallMs ?? STALL_MS)) {
        stalled = true;
        inner.abort();
      }
    }, this.options.stallCheckMs ?? 60_000);
    watchdog.unref();
    liveness.setListening(true);
    try {
      for await (const op of this.options.session.operations(inner.signal)) {
        liveness.noteExchange();
        await this.handle(op);
        if (inner.signal.aborted) break;
      }
      if (stalled) {
        log.error("line.stream_stalled", {});
        return "stalled";
      }
      return signal.aborted ? "stopped" : "ended";
    } catch (err) {
      if (stalled) return "stalled";
      if (signal.aborted) return "stopped";
      log.error("line.stream_failed", { "error.type": errorType(err) });
      return "failed";
    } finally {
      clearInterval(watchdog);
      signal.removeEventListener("abort", onAbort);
      liveness.setListening(false);
    }
  }

  /** Maps one operation and hands its events to the writer. */
  async handle(op: RawOperation): Promise<void> {
    const revision = operationRevision(op);
    const fallbackTime = timeOf(op.createdTime) ?? this.#now();
    const kind = operationKind(op);
    const events: LineEvent[] = [];
    let image: { ref: string; message: LineMessage } | undefined;

    if ((kind === "message" || kind === "edit") && op.message) {
      const raw = op.message;
      const arrivedAt = this.#now();
      try {
        const message = await this.options.session.decrypt(raw);
        const ctx = {
          ownMid: this.options.session.ownMid,
          names: this.options.names,
          arrivedAt,
          fallbackTime,
        };
        const event =
          kind === "message"
            ? await messageEvent(message, ctx)
            : await editEvent(message, ctx);
        if (event) {
          events.push(event);
          if (event.kind === "image" && event.mediaRef) {
            image = { ref: event.mediaRef, message };
          }
        }
      } catch (err) {
        const event = unreadableEvent(raw, {
          ownMid: this.options.session.ownMid,
          fallbackTime,
        });
        this.unreadable++;
        log.warn("line.message_unreadable", { "error.type": errorType(err) });
        if (event) events.push(event);
      }
    } else if (kind === "unsend") {
      const event = unsendEvent(op, {
        ownMid: this.options.session.ownMid,
        fallbackTime,
      });
      if (event) events.push(event);
    }

    const spans = events.map((e) => this.#startSpan(e));
    for (const e of events) {
      this.options.eventsReceived?.add(1, {
        "event.kind": e.kind,
        "chat.kind": e.chatKind,
      });
    }
    this.options.writer.push({
      events,
      revision,
      onStored: () => {
        events.forEach((e, i) => {
          const span = spans[i];
          if (span) this.#endSpan(span, e);
        });
        if (image) this.options.downloadImage(image.ref, image.message);
      },
    });
  }

  #startSpan(e: LineEvent): Span {
    return getTracer("brokk-line").startSpan("line.message", {
      attributes: { "event.kind": e.kind, "chat.kind": e.chatKind },
    });
  }

  #endSpan(span: Span, e: LineEvent): void {
    const delay = Math.max(0, this.#now().getTime() - e.sentAt.getTime());
    span.setAttribute("delay_ms", delay);
    span.setAttribute("inserted", true);
    span.end();
    this.options.storeDelay?.record(delay, { "chat.kind": e.chatKind });
  }
}
