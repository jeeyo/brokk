// The run trace's pieces (Phase 8 addendum, "The run trace") with an
// in-memory span exporter: the `run` span starts at queued_at and carries
// run.status at the end, run.queue_wait and run.session are its children,
// a tool call started from the bus's context is a child of run.session, and
// a later attempt (runs.trace_parent) joins the first attempt's trace.
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import {
  context,
  getTracer,
  setupTelemetry,
  trace,
  type Telemetry,
} from "@brokk/telemetry";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetClock, setClock, TestClock } from "../clock.js";
import { RunEventBus } from "../runs/events.js";
import {
  endRunSpan,
  startSessionSpan,
  toolCallParent,
  traceparentOf,
  withRunSpan,
  type RunTraceRow,
} from "./run-trace.js";

const QUEUED = "2026-11-19T03:00:00.000Z";
const TAKEN = "2026-11-19T03:00:05.000Z";

let spans: InMemorySpanExporter;
let telemetry: Telemetry;
let clock: TestClock;

beforeEach(() => {
  spans = new InMemorySpanExporter();
  telemetry = setupTelemetry({
    serviceName: "brokk-core",
    endpoint: "",
    console: false,
    spanExporter: spans,
  });
  clock = new TestClock(TAKEN);
  setClock(clock);
});

afterEach(async () => {
  resetClock();
  await telemetry.shutdown();
});

function row(over: Partial<RunTraceRow> = {}): RunTraceRow {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    bot_id: "11111111-1111-4111-8111-111111111111",
    origin: "timer",
    priority: 3,
    queued_at: QUEUED,
    sandbox_waits: 0,
    trace_parent: null,
    ...over,
  };
}

const ms = (t: [number, number]) => t[0] * 1000 + Math.round(t[1] / 1e6);

async function attempt(run: RunTraceRow): Promise<string> {
  const tracer = getTracer("runs");
  const bus = new RunEventBus();
  let parent = "";
  await withRunSpan(tracer, run, async (span, waitMs) => {
    expect(waitMs).toBe(clock.now().getTime() - Date.parse(run.queued_at));
    parent = traceparentOf(span);
    bus.setContext(run.id, context.active());
    const session = startSessionSpan(tracer, bus, run.id, "timer");
    await session.run(async () => {
      const tool = tracer.startSpan(
        "tool.call feed_post",
        { attributes: { "tool.name": "feed_post" } },
        toolCallParent(bus, run.id),
      );
      // An integration read inside the tool call.
      tracer
        .startSpan(
          "integration.read fetch_image",
          {},
          trace.setSpan(toolCallParent(bus, run.id), tool),
        )
        .end();
      tool.end();
    });
    // After the session the bus hands out the run's context again.
    expect(trace.getSpan(toolCallParent(bus, run.id))?.spanContext()).toEqual(
      span.spanContext(),
    );
    session.end({
      durationMs: 900,
      toolMs: 200,
      tokensIn: 10,
      tokensOut: 4,
      outcome: "ok",
    });
    endRunSpan(span, {
      status: "succeeded",
      messages: 3,
      tokensIn: 10,
      tokensOut: 4,
      waits: run.sandbox_waits,
    });
  });
  await telemetry.flush();
  return parent;
}

describe("the run trace", () => {
  it("holds run, run.queue_wait, run.session, tool.call and integration.read in one trace", async () => {
    await attempt(row());
    const all = spans.getFinishedSpans();
    const by = (name: string) => {
      const s = all.find((x) => x.name === name);
      if (!s) throw new Error(`no span ${name}`);
      return s;
    };
    const run = by("run");
    const wait = by("run.queue_wait");
    const session = by("run.session");
    const tool = by("tool.call feed_post");
    const read = by("integration.read fetch_image");

    expect(new Set(all.map((s) => s.spanContext().traceId)).size).toBe(1);
    expect(run.parentSpanContext).toBeUndefined();
    expect(wait.parentSpanContext?.spanId).toBe(run.spanContext().spanId);
    expect(session.parentSpanContext?.spanId).toBe(run.spanContext().spanId);
    expect(tool.parentSpanContext?.spanId).toBe(session.spanContext().spanId);
    expect(read.parentSpanContext?.spanId).toBe(tool.spanContext().spanId);

    // The run span starts at queued_at: the trace's length is the wait.
    expect(ms(run.startTime)).toBe(Date.parse(QUEUED));
    expect(ms(wait.startTime)).toBe(Date.parse(QUEUED));
    expect(wait.attributes["wait_ms"]).toBe(5000);
    expect(run.attributes).toMatchObject({
      "run.id": row().id,
      "bot.id": row().bot_id,
      "run.origin": "timer",
      priority: 3,
      "run.status": "succeeded",
      messages: 3,
      tokens_in: 10,
      tokens_out: 4,
      waits: 0,
      outcome: "ok",
    });
    expect(session.attributes).toMatchObject({
      agent: "timer",
      duration_ms: 900,
      model_ms: 700,
      tokens_in: 10,
      tokens_out: 4,
    });
  });

  it("puts a later attempt after a sandbox wait into the first attempt's trace", async () => {
    const first = await attempt(row());
    const firstRun = spans.getFinishedSpans().find((s) => s.name === "run");
    spans.reset();
    clock.set("2026-11-19T03:10:00.000Z");
    await attempt(row({ sandbox_waits: 1, trace_parent: first }));
    const later = spans.getFinishedSpans().find((s) => s.name === "run");
    expect(later?.spanContext().traceId).toBe(firstRun?.spanContext().traceId);
    expect(later?.parentSpanContext?.spanId).toBe(
      firstRun?.spanContext().spanId,
    );
    expect(later?.attributes["waits"]).toBe(1);
    expect(
      spans.getFinishedSpans().filter((s) => s.name === "run.queue_wait"),
    ).toHaveLength(0);
    // queued_at is the first attempt's; the later one starts when taken.
    expect(ms(later?.startTime ?? [0, 0])).toBe(
      Date.parse("2026-11-19T03:10:00.000Z"),
    );
  });

  it("marks a failed run's span with run.status and run.failure", async () => {
    await withRunSpan(getTracer("runs"), row(), async (span) => {
      endRunSpan(span, { status: "failed", failure: "deadline" });
    });
    await telemetry.flush();
    const run = spans.getFinishedSpans().find((s) => s.name === "run");
    expect(run?.attributes).toMatchObject({
      "run.status": "failed",
      "run.failure": "deadline",
    });
  });
});
