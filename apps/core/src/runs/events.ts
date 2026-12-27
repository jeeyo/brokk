// In-process run events for GET /api/runs/{id}/events: status changes, reply
// text, tool outcomes and cards. One brokk-core process serves the web UI and
// runs the worker, so an in-memory bus is enough.

import type { Context } from "@brokk/telemetry";
import type { RunEvent } from "../services.js";

type Listener = (e: RunEvent) => void;

export class RunEventBus {
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly contexts = new Map<string, Context>();
  private readonly waits = new Map<string, Set<() => void>>();
  private readonly texts = new Map<string, string>();
  private readonly stops = new Set<string>();
  private readonly controls = new Map<
    string,
    Set<(signal: "stop" | "steer") => void>
  >();

  /**
   * The owner pressed Stop on a running run. Kept until the worker ends the
   * attempt, so a stop that comes before the worker listens is not lost.
   */
  requestStop(runId: string): void {
    this.stops.add(runId);
    this.control(runId, "stop");
  }

  stopRequested(runId: string): boolean {
    return this.stops.has(runId);
  }

  clearStop(runId: string): void {
    this.stops.delete(runId);
  }

  /** The owner wrote while the run goes on; the worker reads the turn itself. */
  steer(runId: string): void {
    this.control(runId, "steer");
  }

  private control(runId: string, signal: "stop" | "steer"): void {
    for (const l of this.controls.get(runId) ?? []) {
      try {
        l(signal);
      } catch {
        // As for emit.
      }
    }
  }

  onControl(
    runId: string,
    listener: (signal: "stop" | "steer") => void,
  ): () => void {
    let set = this.controls.get(runId);
    if (!set) {
      set = new Set();
      this.controls.set(runId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.controls.delete(runId);
    };
  }

  /**
   * The owner reply streamed so far, kept while the run streams so that a
   * page that subscribes late (opened again, or reconnected) starts from it.
   * Read it in the same tick as `on`, before any await: `emit` is
   * synchronous, so every text event after that read reaches the listener
   * and none before it does.
   */
  setText(runId: string, text: string): void {
    this.texts.set(runId, text);
  }

  textOf(runId: string): string | undefined {
    return this.texts.get(runId);
  }

  /** At the end of an attempt: the run ended, or it waits for its sandbox. */
  clearText(runId: string): void {
    this.texts.delete(runId);
  }

  /**
   * Phase 7: a sandbox tool answered `sandbox_not_ready`, so the worker sets
   * the run aside. A separate channel, so the mark never reaches the web
   * UI's event stream.
   */
  markSandboxWait(runId: string): void {
    for (const l of this.waits.get(runId) ?? []) {
      try {
        l();
      } catch {
        // As for emit.
      }
    }
  }

  onSandboxWait(runId: string, listener: () => void): () => void {
    let set = this.waits.get(runId);
    if (!set) {
      set = new Set();
      this.waits.set(runId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.waits.delete(runId);
    };
  }

  /** The running run's span context, so tool spans become its children. */
  setContext(runId: string, ctx: Context | undefined): void {
    if (ctx) this.contexts.set(runId, ctx);
    else this.contexts.delete(runId);
  }

  contextOf(runId: string): Context | undefined {
    return this.contexts.get(runId);
  }

  emit(runId: string, event: RunEvent): void {
    // However the run ends (finished, cancelled, failed while waiting), its
    // streamed text is no longer needed: the stored reply takes over.
    if (event.type === "done") this.texts.delete(runId);
    for (const l of this.listeners.get(runId) ?? []) {
      try {
        l(event);
      } catch {
        // A listener's failure never stops a run.
      }
    }
  }

  on(runId: string, listener: Listener): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(runId);
    };
  }
}
