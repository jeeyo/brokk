// Carries a trace from one brokk process to the next on HTTP calls (W3C
// trace context: the traceparent and tracestate headers), so a run's trace
// continues into an integration.
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  context,
  propagation,
  type Context,
  type TextMapGetter,
} from "@opentelemetry/api";
import { errorType, getTracer } from "./spans.js";

type IncomingHeaders = Readonly<Record<string, string | string[] | undefined>>;

const headerGetter: TextMapGetter<IncomingHeaders> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => {
    const lower = key.toLowerCase();
    const found = Object.keys(carrier).find((k) => k.toLowerCase() === lower);
    return found === undefined ? undefined : carrier[found];
  },
};

/** Outgoing: a copy of `headers` with traceparent and tracestate for the active context. */
export function injectTraceHeaders(
  headers: Record<string, string> = {},
): Record<string, string> {
  const out = { ...headers };
  propagation.inject(context.active(), out);
  return out;
}

/** Incoming: the context carried by a request's headers (Node's IncomingHttpHeaders or a plain record). */
export function extractTraceContext(headers: IncomingHeaders): Context {
  return propagation.extract(ROOT_CONTEXT, headers, headerGetter);
}

/** Runs `fn` with the incoming request's trace as the active context. */
export function withIncomingTrace<T>(headers: IncomingHeaders, fn: () => T): T {
  return context.with(extractTraceContext(headers), fn);
}

/**
 * fetch with a client span named "HTTP <METHOD>" and trace headers. Records
 * http.method, http.status_code, duration_ms and outcome; never the URL.
 */
export async function tracedFetch(
  input: string | URL,
  init: RequestInit = {},
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const tracer = getTracer("@brokk/telemetry/http-client");
  return tracer.startActiveSpan(
    `HTTP ${method}`,
    { kind: SpanKind.CLIENT, attributes: { "http.method": method } },
    async (span) => {
      const started = performance.now();
      try {
        const headers = new Headers(init.headers);
        propagation.inject(context.active(), headers, {
          set: (carrier, key, value) => carrier.set(key, value),
        });
        const response = await fetch(input, { ...init, headers });
        span.setAttribute("http.status_code", response.status);
        span.setAttribute("outcome", response.ok ? "ok" : "error");
        if (response.status >= 500)
          span.setStatus({ code: SpanStatusCode.ERROR });
        return response;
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
