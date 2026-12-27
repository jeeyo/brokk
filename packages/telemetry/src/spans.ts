// Tracer and meter access, and a helper that wraps work in a span.
import {
  SpanKind,
  SpanStatusCode,
  metrics,
  trace,
  type Meter,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type { Fields } from "./allowed-fields.js";

export function getTracer(scope: string): Tracer {
  return trace.getTracer(scope);
}

export function getMeter(scope: string): Meter {
  return metrics.getMeter(scope);
}

/** A short, text-free name for an error: its code if it has one, else its class. */
export function errorType(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code))
      return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name))
      return name;
  }
  return "unknown";
}

/**
 * Runs `fn` inside a new active span named `name` (a fixed string, never
 * message text). Sets `outcome` to "ok" or "error", `error.type` on failure,
 * and `duration_ms`, then ends the span.
 */
export async function withSpan<T>(
  tracer: Tracer,
  name: string,
  fields: Fields,
  fn: (span: Span) => Promise<T> | T,
  kind: SpanKind = SpanKind.INTERNAL,
): Promise<T> {
  return tracer.startActiveSpan(
    name,
    { kind, attributes: fields },
    async (span) => {
      const started = performance.now();
      try {
        const result = await fn(span);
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
          Math.round(performance.now() - started),
        );
        span.end();
      }
    },
  );
}
