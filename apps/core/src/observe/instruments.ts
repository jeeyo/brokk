// brokk-core's metrics, defined in one place. Later phases add theirs here.
//
// Phase 1:
//   brokk.http.requests       counter, by http.method, http.route, http.status_code
//   brokk.http.duration       histogram in ms, same attributes
//   brokk.db.pool.in_use      gauge: database connections running a query now
//
// Phase 2:
//   brokk.integration.heartbeat_age   gauge in s, by integration (from heartbeat rows)
//   brokk.integration.connected       gauge 0 or 1, by integration (from heartbeat rows)
//   brokk.integration.calls           counter, by integration, read.name, outcome
//   brokk.integration.call_duration   histogram in ms, by integration, read.name
//
// Phase 3 (addendum, "Telemetry"):
//   brokk.queue.length            gauge, by run.origin
//   brokk.queue.wait              histogram in ms, by run.origin
//   brokk.runs                    counter, by run.origin, outcome (a final status)
//   brokk.run.duration            histogram in ms, by run.origin, outcome
//   brokk.run.model_time          histogram in ms, by run.origin
//   brokk.run.tokens              histogram per run, by run.origin, direction
//   brokk.run.messages            histogram per run, by run.origin
//   brokk.run.deadline_stops      counter, by run.origin
//   brokk.tool.calls              counter, by tool.name, outcome
//   brokk.tool.duration           histogram in ms, by tool.name
//   brokk.tool.refused            counter, by tool.name, reason
//   brokk.schedules.paused        gauge, by kind
//   brokk.timers.skipped          counter
//   brokk.requests                gauge, by request.kind, request.state
//   brokk.requests.answer_time    histogram in s, by request.kind, request.state
//   brokk.checkpoints             counter, by outcome, checkpoint.cause
//   brokk.checkpoint.duration     histogram in ms, same attributes
//   brokk.reply.first_text        histogram in ms: an owner's message to the
//                                 first words of its reply, waiting included
//   brokk.harness.up              gauge 0 or 1
//   brokk.harness.cleanup_failures counter, by error.type

import { RUN_ORIGINS } from "@brokk/db";
import {
  LONG_MS_BUCKETS,
  TOKEN_BUCKETS,
  getMeter,
  startAtZero,
  type Counter,
  type Histogram,
} from "@brokk/telemetry";

export interface RequestMetric {
  method: string;
  route: string;
  statusCode: number;
  durationMs: number;
}

export interface IntegrationCallMetric {
  integration: string;
  /** The read query's name, or "login", "health", "capabilities". */
  name: string;
  /** "ok", or an error code such as "unavailable". */
  outcome: string;
  durationMs: number;
}

/** One integration's connection, from heartbeat rows. */
export interface IntegrationConnectionSample {
  integration: string;
  /** Seconds since the latest heartbeat; undefined with none. */
  heartbeatAgeSeconds: number | undefined;
  connected: boolean;
}

/** `reply`: an owner run waits for it. */
export type CheckpointCause = "reply" | "background";

export interface RunEndMetric {
  origin: string;
  /** The final status. */
  outcome: string;
  durationMs: number;
  modelMs: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  messages: number;
}

/** Phase 3's run, tool, schedule and request metrics. */
export interface RunInstruments {
  queueWait(origin: string, ms: number): void;
  runEnded(m: RunEndMetric): void;
  deadlineStop(origin: string): void;
  toolCall(tool: string, outcome: string, durationMs: number): void;
  toolRefused(tool: string, reason: string): void;
  timerSkipped(): void;
  requestAnswered(kind: string, state: string, seconds: number): void;
  checkpoint(outcome: string, cause: CheckpointCause, ms: number): void;
  firstText(ms: number): void;
  cleanupFailure(step: string): void;
  harnessUp(up: boolean): void;
}

/** Counts read from the database for the Phase 3 gauges. */
export interface RunGaugeSample {
  queue: { origin: string; count: number }[];
  paused: { kind: string; count: number }[];
  requests: { kind: string; state: string; count: number }[];
}

export interface CoreInstruments extends RunInstruments {
  recordRequest(m: RequestMetric): void;
  recordIntegrationCall(m: IntegrationCallMetric): void;
  /** Starts the call counts of these tools at 0. */
  knownTools(names: readonly string[]): void;
}

/** Instruments that record nothing, for tests. */
export const noRunInstruments: RunInstruments = {
  queueWait() {},
  runEnded() {},
  deadlineStop() {},
  toolCall() {},
  toolRefused() {},
  timerSkipped() {},
  requestAnswered() {},
  checkpoint() {},
  firstText() {},
  cleanupFailure() {},
  harnessUp() {},
};

export interface InstrumentOptions {
  /** Reads the number of pool connections in use; from DbClient.poolInUse. */
  poolInUse?: () => Promise<number>;
  /** Reads each switched-on integration's connection from heartbeat rows. */
  integrationConnections?: () => Promise<IntegrationConnectionSample[]>;
  /** Reads the queue, paused schedules and requests (Phase 3). */
  runGauges?: () => Promise<RunGaugeSample>;
}

export function createInstruments(
  options: InstrumentOptions = {},
): CoreInstruments {
  const meter = getMeter("brokk-core");

  const requests: Counter = meter.createCounter("brokk.http.requests", {
    description: "HTTP requests handled, by route and status",
  });
  const duration: Histogram = meter.createHistogram("brokk.http.duration", {
    description: "HTTP request duration, by route and status",
    unit: "ms",
  });

  if (options.poolInUse) {
    const read = options.poolInUse;
    const gauge = meter.createObservableGauge("brokk.db.pool.in_use", {
      description: "Database pool connections running a query now",
    });
    gauge.addCallback(async (result) => {
      try {
        result.observe(await read());
      } catch {
        // The database is not answering; report nothing for this interval.
      }
    });
  }

  const calls: Counter = meter.createCounter("brokk.integration.calls", {
    description: "Calls to integrations and LINE read queries, by outcome",
  });
  const callDuration: Histogram = meter.createHistogram(
    "brokk.integration.call_duration",
    { description: "Duration of integration calls", unit: "ms" },
  );

  if (options.integrationConnections) {
    const read = options.integrationConnections;
    const age = meter.createObservableGauge("brokk.integration.heartbeat_age", {
      description: "Seconds since the latest heartbeat row",
      unit: "s",
    });
    const connected = meter.createObservableGauge(
      "brokk.integration.connected",
      { description: "1 when the latest heartbeat is within two minutes" },
    );
    meter.addBatchObservableCallback(
      async (result) => {
        try {
          for (const s of await read()) {
            const attributes = { integration: s.integration };
            if (s.heartbeatAgeSeconds !== undefined)
              result.observe(age, s.heartbeatAgeSeconds, attributes);
            result.observe(connected, s.connected ? 1 : 0, attributes);
          }
        } catch {
          // The database is not answering; report nothing for this interval.
        }
      },
      [age, connected],
    );
  }

  const run = runInstruments(meter, options.runGauges);

  return {
    ...run,
    recordIntegrationCall({ integration, name, outcome, durationMs }) {
      calls.add(1, { integration, "read.name": name, outcome });
      callDuration.record(durationMs, { integration, "read.name": name });
    },
    recordRequest({ method, route, statusCode, durationMs }) {
      const attributes = {
        "http.method": method,
        "http.route": route,
        "http.status_code": statusCode,
      };
      requests.add(1, attributes);
      duration.record(durationMs, attributes);
    },
  };
}

function runInstruments(
  meter: ReturnType<typeof getMeter>,
  gauges: InstrumentOptions["runGauges"],
): RunInstruments & Pick<CoreInstruments, "knownTools"> {
  const queueWait = meter.createHistogram("brokk.queue.wait", {
    description: "Time a run waited in the queue",
    unit: "ms",
    advice: { explicitBucketBoundaries: LONG_MS_BUCKETS },
  });
  const runs = meter.createCounter("brokk.runs", {
    description: "Runs ended, by origin and final status",
  });
  const runDuration = meter.createHistogram("brokk.run.duration", {
    description: "Run duration from start to end",
    unit: "ms",
    advice: { explicitBucketBoundaries: LONG_MS_BUCKETS },
  });
  const modelTime = meter.createHistogram("brokk.run.model_time", {
    description: "Session time minus tool time",
    unit: "ms",
    advice: { explicitBucketBoundaries: LONG_MS_BUCKETS },
  });
  const tokens = meter.createHistogram("brokk.run.tokens", {
    description: "Tokens per run, by direction",
    advice: { explicitBucketBoundaries: TOKEN_BUCKETS },
  });
  const messages = meter.createHistogram("brokk.run.messages", {
    description: "Messages given and fetched per run",
  });
  const deadlineStops = meter.createCounter("brokk.run.deadline_stops", {
    description: "Runs stopped at their deadline",
  });
  const toolCalls = meter.createCounter("brokk.tool.calls", {
    description: "Tool calls, by tool and outcome",
  });
  const toolDuration = meter.createHistogram("brokk.tool.duration", {
    description: "Tool call duration",
    unit: "ms",
    advice: { explicitBucketBoundaries: LONG_MS_BUCKETS },
  });
  const toolRefused = meter.createCounter("brokk.tool.refused", {
    description: "Refused tool calls, by tool and reason",
  });
  const timersSkipped = meter.createCounter("brokk.timers.skipped", {
    description: "Timer runs skipped",
  });
  const answerTime = meter.createHistogram("brokk.requests.answer_time", {
    description: "Time from a request to its answer",
    unit: "s",
  });
  const checkpoints = meter.createCounter("brokk.checkpoints", {
    description: "Conversation checkpoints, by outcome",
  });
  const checkpointDuration = meter.createHistogram(
    "brokk.checkpoint.duration",
    {
      description: "Time one checkpoint took, by outcome and cause",
      unit: "ms",
      advice: { explicitBucketBoundaries: LONG_MS_BUCKETS },
    },
  );
  const firstText = meter.createHistogram("brokk.reply.first_text", {
    description: "Time from an owner's message to the reply's first words",
    unit: "ms",
    advice: { explicitBucketBoundaries: LONG_MS_BUCKETS },
  });
  const cleanupFailures = meter.createCounter(
    "brokk.harness.cleanup_failures",
    { description: "Failed run clean-up steps, by step" },
  );
  startAtZero(
    runs,
    RUN_ORIGINS.flatMap((origin) =>
      ["succeeded", "failed", "cancelled"].map((outcome) => ({
        "run.origin": origin,
        outcome,
      })),
    ),
  );
  startAtZero(
    deadlineStops,
    RUN_ORIGINS.map((origin) => ({ "run.origin": origin })),
  );
  startAtZero(timersSkipped);
  startAtZero(
    checkpoints,
    ["ok", "failed", "stopped"].flatMap((outcome) =>
      ["reply", "background"].map((cause) => ({
        outcome,
        "checkpoint.cause": cause,
      })),
    ),
  );
  startAtZero(
    cleanupFailures,
    ["session", "mcp", "directory"].map((step) => ({ "error.type": step })),
  );
  let harnessUp: number | undefined;
  const up = meter.createObservableGauge("brokk.harness.up", {
    description: "1 when brokk-harness answered the latest call",
  });
  up.addCallback((result) => {
    if (harnessUp !== undefined) result.observe(harnessUp);
  });

  if (gauges) {
    const length = meter.createObservableGauge("brokk.queue.length", {
      description: "Queued runs, by origin",
    });
    const paused = meter.createObservableGauge("brokk.schedules.paused", {
      description: "Paused timers and triggers",
    });
    const requests = meter.createObservableGauge("brokk.requests", {
      description: "Requests, by kind and state",
    });
    meter.addBatchObservableCallback(
      async (result) => {
        try {
          const g = await gauges();
          for (const q of g.queue)
            result.observe(length, q.count, { "run.origin": q.origin });
          for (const p of g.paused)
            result.observe(paused, p.count, { kind: p.kind });
          for (const r of g.requests)
            result.observe(requests, r.count, {
              "request.kind": r.kind,
              "request.state": r.state,
            });
        } catch {
          // The database is not answering; report nothing for this interval.
        }
      },
      [length, paused, requests],
    );
  }

  return {
    queueWait(origin, ms) {
      queueWait.record(ms, { "run.origin": origin });
    },
    runEnded(m) {
      const a = { "run.origin": m.origin, outcome: m.outcome };
      runs.add(1, a);
      runDuration.record(m.durationMs, a);
      if (m.modelMs !== null)
        modelTime.record(m.modelMs, { "run.origin": m.origin });
      if (m.tokensIn !== null)
        tokens.record(m.tokensIn, { "run.origin": m.origin, direction: "in" });
      if (m.tokensOut !== null)
        tokens.record(m.tokensOut, {
          "run.origin": m.origin,
          direction: "out",
        });
      messages.record(m.messages, { "run.origin": m.origin });
    },
    deadlineStop(origin) {
      deadlineStops.add(1, { "run.origin": origin });
    },
    toolCall(tool, outcome, durationMs) {
      toolCalls.add(1, { "tool.name": tool, outcome });
      toolDuration.record(durationMs, { "tool.name": tool });
    },
    toolRefused(tool, reason) {
      toolRefused.add(1, { "tool.name": tool, reason });
    },
    timerSkipped() {
      timersSkipped.add(1);
    },
    requestAnswered(kind, state, seconds) {
      answerTime.record(seconds, {
        "request.kind": kind,
        "request.state": state,
      });
    },
    checkpoint(outcome, cause, ms) {
      const a = { outcome, "checkpoint.cause": cause };
      checkpoints.add(1, a);
      checkpointDuration.record(ms, a);
    },
    firstText(ms) {
      firstText.record(ms);
    },
    knownTools(names) {
      startAtZero(
        toolCalls,
        names.flatMap((name) =>
          ["ok", "refused", "error"].map((outcome) => ({
            "tool.name": name,
            outcome,
          })),
        ),
      );
    },
    cleanupFailure(step) {
      cleanupFailures.add(1, { "error.type": step });
    },
    harnessUp(isUp) {
      harnessUp = isUp ? 1 : 0;
    },
  };
}
