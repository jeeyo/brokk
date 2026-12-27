// A field whose name is not on the allowed list is not exported: spans,
// span events, logs and metric attributes, checked with in-memory exporters.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryLogRecordExporter } from "@opentelemetry/sdk-logs";
import { MetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
  ALLOWED_FIELDS,
  INVALID_EVENT_NAME,
  LONG_MS_BUCKETS,
  extractTraceContext,
  filterFields,
  getLogger,
  getMeter,
  getTracer,
  injectTraceHeaders,
  setupTelemetry,
  startAtZero,
  trace,
  context,
  withSpan,
  type Fields,
  type Telemetry,
} from "../src/index.js";

const SECRET = "secret message text from a chat";

class TestMetricReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

let spans: InMemorySpanExporter;
let logRecords: InMemoryLogRecordExporter;
let reader: TestMetricReader;
let telemetry: Telemetry;

beforeEach(() => {
  spans = new InMemorySpanExporter();
  logRecords = new InMemoryLogRecordExporter();
  reader = new TestMetricReader();
  telemetry = setupTelemetry({
    serviceName: "brokk-test",
    endpoint: "",
    console: false,
    spanExporter: spans,
    logExporter: logRecords,
    metricReader: reader,
  });
});

afterEach(async () => {
  await telemetry.shutdown();
  vi.restoreAllMocks();
});

describe("allowed fields", () => {
  it("is exactly the Phase 1 to 13 list", () => {
    expect([...ALLOWED_FIELDS].sort()).toEqual(
      [
        "http.method",
        "http.route",
        "http.status_code",
        "duration_ms",
        "run.id",
        "bot.id",
        "integration",
        "outcome",
        "error.type",
        "count",
        "event.kind",
        "chat.kind",
        "read.name",
        "login.state",
        "service.state",
        "delay_ms",
        "inserted",
        "bytes",
        "gap_s",
        "run.origin",
        "run.status",
        "run.failure",
        "tool.name",
        "request.id",
        "request.kind",
        "request.subject",
        "request.state",
        "timer.id",
        "trigger.id",
        "conversation.id",
        "priority",
        "wait_ms",
        "tokens_in",
        "tokens_out",
        "messages",
        "chats",
        "turns",
        "chars",
        "reason",
        "direction",
        "agent",
        "kind",
        "memory.scope",
        "memory.page_id",
        "memory.marked",
        "results",
        "proposal.action",
        "item.kind",
        "attempt",
        "caldav.status",
        "caldav.method",
        "action.outcome",
        "view.id",
        "view.reason",
        "components",
        "push.kind",
        "push.status",
        "subscription.id",
        "image.type",
        // Phase 7
        "sandbox.status",
        "sandbox.cause",
        "sandbox.stop_reason",
        "opensandbox.op",
        "proxy.outcome",
        "exit_code",
        "waits",
        // Phase 8
        "retention.step",
        "model_ms",
        // Phase 11: the user's id (a uuid), never a name.
        "user.id",
        "checkpoint.cause",
        // Phase 13
        "watch.id",
      ].sort(),
    );
  });

  it("filterFields drops unknown names and non-scalar values", () => {
    expect(
      filterFields({
        count: 3,
        body: SECRET,
        "run.id": "r1",
        outcome: { nested: SECRET },
      }),
    ).toEqual({ count: 3, "run.id": "r1" });
  });
});

describe("spans", () => {
  it("export only allowed attributes, on the span, its events and links", async () => {
    const tracer = getTracer("test");
    const span = tracer.startSpan("GET /api/me", {
      attributes: { "http.route": "/api/me", "message.body": SECRET },
    });
    span.setAttribute("chat.text", SECRET);
    span.setAttributes({ count: 2, prompt: SECRET });
    span.addEvent("step", { integration: "line", "tool.arguments": SECRET });
    span.recordException(new Error(SECRET));
    span.setStatus({ code: 2, message: SECRET });
    span.end();
    await telemetry.flush();

    const [exported] = spans.getFinishedSpans();
    expect(exported).toBeDefined();
    expect(exported?.attributes).toEqual({ "http.route": "/api/me", count: 2 });
    expect(exported?.events.map((e) => e.attributes)).toEqual([
      { integration: "line" },
      {},
    ]);
    expect(exported?.status).toEqual({ code: 2 });
    expect(
      JSON.stringify({
        a: exported?.attributes,
        e: exported?.events,
        s: exported?.status,
        l: exported?.links,
        n: exported?.name,
      }),
    ).not.toContain(SECRET);
  });

  it("withSpan sets outcome, error.type and duration_ms", async () => {
    const tracer = getTracer("test");
    await expect(
      withSpan(tracer, "run.step", { "run.id": "r1" }, () => {
        throw new TypeError(SECRET);
      }),
    ).rejects.toThrow();
    const [exported] = spans.getFinishedSpans();
    expect(exported?.attributes["run.id"]).toBe("r1");
    expect(exported?.attributes.outcome).toBe("error");
    expect(exported?.attributes["error.type"]).toBe("TypeError");
    expect(typeof exported?.attributes.duration_ms).toBe("number");
  });
});

describe("logs", () => {
  it("export only allowed attributes and carry the trace id", async () => {
    const log = getLogger("test");
    const tracer = getTracer("test");
    let traceId = "";
    tracer.startActiveSpan("work", (span) => {
      traceId = span.spanContext().traceId;
      // The type forbids unknown names; the cast stands for a caller that ignores it.
      log.info("test.event", {
        count: 1,
        body: SECRET,
        "sender.name": SECRET,
      } as Fields);
      span.end();
    });
    await telemetry.flush();

    const [record] = logRecords.getFinishedLogRecords();
    expect(record?.attributes).toEqual({ count: 1 });
    expect(record?.body).toBe("test.event");
    expect(record?.spanContext?.traceId).toBe(traceId);
    expect(
      JSON.stringify({ a: record?.attributes, b: record?.body }),
    ).not.toContain(SECRET);
  });

  it("replace an event name that is not a fixed dotted name", async () => {
    getLogger("test").warn(SECRET);
    await telemetry.flush();
    const [record] = logRecords.getFinishedLogRecords();
    expect(record?.body).toBe(INVALID_EVENT_NAME);
  });

  it("write filtered JSON lines with the trace id to stdout when console is on", async () => {
    await telemetry.shutdown();
    telemetry = setupTelemetry({
      serviceName: "brokk-test",
      endpoint: "",
      console: true,
    });
    const lines: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    let traceId = "";
    getTracer("test").startActiveSpan("work", (span) => {
      traceId = span.spanContext().traceId;
      getLogger("http").info("http.request", {
        "http.status_code": 200,
        url: SECRET,
      } as Fields);
      span.end();
    });
    vi.restoreAllMocks();

    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(line).toMatchObject({
      level: "info",
      service: "brokk-test",
      scope: "http",
      event: "http.request",
      trace_id: traceId,
      "http.status_code": 200,
    });
    expect(lines[0]).not.toContain(SECRET);
  });
});

describe("metrics", () => {
  it("keep only allowed attribute names", async () => {
    const counter = getMeter("test").createCounter("brokk.test.requests");
    counter.add(1, { "http.route": "/healthz", "message.text": SECRET });
    const { resourceMetrics } = await reader.collect();
    const points = resourceMetrics.scopeMetrics.flatMap((s) =>
      s.metrics.flatMap((m) => m.dataPoints.map((p) => p.attributes)),
    );
    expect(points).toEqual([{ "http.route": "/healthz" }]);
  });

  it("export a counter started at zero, and keep a histogram's own limits", async () => {
    const meter = getMeter("test");
    const counter = meter.createCounter("brokk.test.outcomes");
    startAtZero(counter, [{ outcome: "ok" }, { outcome: "failed" }]);
    meter
      .createHistogram("brokk.test.duration", {
        unit: "ms",
        advice: { explicitBucketBoundaries: LONG_MS_BUCKETS },
      })
      .record(50_000);
    const { resourceMetrics } = await reader.collect();
    const [outcomes, duration] = resourceMetrics.scopeMetrics.flatMap(
      (s) => s.metrics,
    );
    expect(outcomes?.dataPoints.map((p) => [p.attributes, p.value])).toEqual([
      [{ outcome: "ok" }, 0],
      [{ outcome: "failed" }, 0],
    ]);
    const { buckets } = duration?.dataPoints[0]?.value as {
      buckets: { boundaries: number[]; counts: number[] };
    };
    expect(buckets.boundaries).toEqual(LONG_MS_BUCKETS);
    // Not in the last bucket, which has no upper limit.
    expect(buckets.counts.at(-1)).toBe(0);
  });
});

describe("propagation", () => {
  it("carries the trace id from an outgoing call to the incoming side", () => {
    const tracer = getTracer("test");
    let headers: Record<string, string> = {};
    let traceId = "";
    tracer.startActiveSpan("caller", (span) => {
      traceId = span.spanContext().traceId;
      headers = injectTraceHeaders({ accept: "application/json" });
      span.end();
    });
    expect(headers.accept).toBe("application/json");
    expect(headers.traceparent).toContain(traceId);

    const incoming = extractTraceContext({ Traceparent: headers.traceparent });
    const child = tracer.startSpan("callee", {}, incoming);
    expect(child.spanContext().traceId).toBe(traceId);
    child.end();
    expect(trace.getSpan(context.active())).toBeUndefined();
  });
});

describe("setup", () => {
  it("sends nothing when no collector address is set", async () => {
    await telemetry.shutdown();
    const saved = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    try {
      telemetry = setupTelemetry({ serviceName: "brokk-test", console: false });
      expect(telemetry.exporting).toBe(false);
    } finally {
      if (saved !== undefined) process.env.OTEL_EXPORTER_OTLP_ENDPOINT = saved;
    }
  });
});
