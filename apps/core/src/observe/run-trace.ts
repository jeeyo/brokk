// One trace per run (Phase 8 addendum, "The run trace").
//
//   run                  parent: none, or runs.trace_parent (a later attempt
//                        after a sandbox wait); from queued_at to the
//                        attempt's end; run.id, bot.id, run.origin,
//                        priority, and at the end run.status, run.failure,
//                        messages, tokens_in, tokens_out, waits
//   run.queue_wait       child of the first attempt's run; queued_at to
//                        start; wait_ms
//   run.session          child of run; session create to idle or interrupt;
//                        agent, tokens_in, tokens_out, duration_ms, model_ms
//                        (session time minus tool time)
//   tool.call <tool>     child of run.session (the bus hands the tool server
//                        the session's context); tool.name, outcome,
//                        error.type
//   integration.*, opensandbox.call, sandbox.exec, memory.*, view.check,
//   image.fetch          children of the tool call (their own modules)
//
// The worker (runs/worker.ts) and the tool server (harness/tool-server.ts)
// call these; nothing here holds text.

import {
  SpanStatusCode,
  context,
  errorType,
  extractTraceContext,
  trace,
  type Context,
  type Span,
  type Tracer,
} from "@brokk/telemetry";
import { now } from "../clock.js";
import type { RunEventBus } from "../runs/events.js";

export interface RunTraceRow {
  id: string;
  bot_id: string;
  origin: string;
  priority: number;
  queued_at: string;
  sandbox_waits: number;
  trace_parent: string | null;
}

/** The W3C traceparent of a span. */
export function traceparentOf(span: Pick<Span, "spanContext">): string {
  const c = span.spanContext();
  return `00-${c.traceId}-${c.spanId}-${c.traceFlags.toString(16).padStart(2, "0")}`;
}

/** A later attempt's parent: the first attempt's `run` span (runs.trace_parent). */
export function runParentContext(run: RunTraceRow): Context {
  return run.trace_parent
    ? extractTraceContext({ traceparent: run.trace_parent })
    : context.active();
}

/**
 * When an attempt's `run` span starts: the run's `queued_at` for the first
 * attempt, so the trace's length is the owner's wait. A later attempt starts
 * when the worker takes it again (the time it was queued again is not
 * stored; queued_at stays the first attempt's).
 */
export function runSpanStart(run: RunTraceRow, takenAt: Date): Date {
  return run.sandbox_waits > 0 ? takenAt : new Date(run.queued_at);
}

/**
 * Runs `fn` inside the attempt's `run` span (active), with outcome,
 * error.type and duration_ms set as withSpan does, and the
 * `run.queue_wait` child recorded first.
 */
export async function withRunSpan<T>(
  tracer: Tracer,
  run: RunTraceRow,
  fn: (span: Span, waitMs: number) => Promise<T>,
): Promise<T> {
  const takenAt = now();
  const startTime = runSpanStart(run, takenAt);
  const parent = runParentContext(run);
  return tracer.startActiveSpan(
    "run",
    {
      startTime,
      attributes: {
        "run.id": run.id,
        "run.origin": run.origin,
        "bot.id": run.bot_id,
        priority: run.priority,
      },
    },
    parent,
    async (span) => {
      const queuedAt = new Date(run.queued_at);
      const waitMs = Math.max(0, takenAt.getTime() - queuedAt.getTime());
      // The first attempt's queue wait. A later attempt has none of its
      // own: the time between attempts is the sandbox wait, shown by the gap.
      if (run.sandbox_waits === 0)
        tracer
          .startSpan("run.queue_wait", {
            startTime: queuedAt,
            attributes: { wait_ms: waitMs },
          })
          .end(takenAt);
      try {
        const result = await fn(span, waitMs);
        span.setAttribute("outcome", "ok");
        return result;
      } catch (error) {
        span.setAttribute("outcome", "error");
        span.setAttribute("error.type", errorType(error));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.setAttribute(
          "duration_ms",
          Math.max(0, now().getTime() - startTime.getTime()),
        );
        span.end();
      }
    },
  );
}

export interface RunEnd {
  status: string;
  failure?: string | null | undefined;
  messages?: number | undefined;
  tokensIn?: number | null | undefined;
  tokensOut?: number | null | undefined;
  waits?: number | undefined;
}

/** The `run` span's fields at the attempt's end, so Tempo can find failed runs. */
export function endRunSpan(
  span: Pick<Span, "setAttribute">,
  end: RunEnd,
): void {
  span.setAttribute("run.status", end.status);
  if (end.failure) span.setAttribute("run.failure", end.failure);
  if (end.messages !== undefined) span.setAttribute("messages", end.messages);
  if (end.tokensIn !== null && end.tokensIn !== undefined)
    span.setAttribute("tokens_in", end.tokensIn);
  if (end.tokensOut !== null && end.tokensOut !== undefined)
    span.setAttribute("tokens_out", end.tokensOut);
  if (end.waits !== undefined) span.setAttribute("waits", end.waits);
}

export interface SessionEnd {
  durationMs: number;
  toolMs?: number | undefined;
  tokensIn?: number | null | undefined;
  tokensOut?: number | null | undefined;
  outcome: "ok" | "error" | "interrupted";
}

export interface SessionSpan {
  /** Runs `fn` with the session as the active context and the bus's context for the run (so tool calls are its children). */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Ends the span with an error type. */
  fail(error: unknown): void;
  /** Ends the span with its fields; model_ms = duration minus tool time. */
  end(fields: SessionEnd): void;
}

/** Starts `run.session`, a child of the active (`run`) context. */
export function startSessionSpan(
  tracer: Tracer,
  bus: Pick<RunEventBus, "setContext" | "contextOf">,
  runId: string,
  agent: string,
): SessionSpan {
  const parent = context.active();
  const span = tracer.startSpan(
    "run.session",
    { attributes: { "run.id": runId, agent } },
    parent,
  );
  const ctx = trace.setSpan(parent, span);
  let ended = false;
  return {
    async run(fn) {
      const before = bus.contextOf(runId);
      bus.setContext(runId, ctx);
      try {
        return await context.with(ctx, fn);
      } finally {
        bus.setContext(runId, before);
      }
    },
    fail(error) {
      if (ended) return;
      ended = true;
      span.setAttribute("outcome", "error");
      span.setAttribute("error.type", errorType(error));
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    },
    end(f) {
      if (ended) return;
      ended = true;
      span.setAttribute("outcome", f.outcome);
      span.setAttribute("duration_ms", f.durationMs);
      if (f.toolMs !== undefined)
        span.setAttribute("model_ms", Math.max(0, f.durationMs - f.toolMs));
      if (f.tokensIn !== null && f.tokensIn !== undefined)
        span.setAttribute("tokens_in", f.tokensIn);
      if (f.tokensOut !== null && f.tokensOut !== undefined)
        span.setAttribute("tokens_out", f.tokensOut);
      if (f.outcome === "error") span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    },
  };
}

/** The tool server's parent for a `tool.call` span: the running session, else the run, else the active context. */
export function toolCallParent(
  bus: Pick<RunEventBus, "contextOf">,
  runId: string,
): Context {
  return bus.contextOf(runId) ?? context.active();
}
