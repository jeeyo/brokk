// The metrics catalogue (Phase 8 addendum, "The metrics catalogue") as data,
// and the rule that turns an OpenTelemetry metric into the names Prometheus
// shows for it after Alloy's `otelcol.exporter.prometheus`.
//
// Every metric a brokk process defines is listed here. Lane A's instrument
// tests (apps/core and each integration app) read the names from the meter in
// use and fail when one is missing. `scripts/dashboards.ts check` reads every
// Prometheus query in `dashboards/*.json` and the monitoring rules and fails
// on a metric or label that is not derived from this file.
//
// If Prometheus shows other names than this rule gives, change
// `prometheusName` (and `prometheusLabel`) here; nothing else holds the rule.
//
// Plain TypeScript with erasable syntax only, so Node runs it directly and
// vitest imports it from any package.

export type MetricKind = "counter" | "histogram" | "gauge";

/** The brokk process that defines the metric (its `job` in Prometheus). */
export type MetricProcess =
  "core" | "line" | "caldav" | "sandbox-internal-proxy" | "decision";

/** Units brokk declares on instruments (UCUM, as OpenTelemetry uses). */
export type MetricUnit = "ms" | "s" | "By";

export interface Metric {
  /** The OpenTelemetry instrument name, for example `brokk.runs`. */
  readonly name: string;
  readonly kind: MetricKind;
  /** The declared unit; absent when the instrument declares none. */
  readonly unit?: MetricUnit;
  /** Attribute names as recorded (dots kept). */
  readonly attributes: readonly string[];
  readonly process: MetricProcess;
  /** The phase that added it. */
  readonly phase: number;
}

/** The OpenTelemetry `service.name` of each process; Prometheus's `job`. */
export const SERVICE_NAMES: Readonly<Record<MetricProcess, string>> = {
  core: "brokk-core",
  line: "brokk-line",
  caldav: "brokk-caldav",
  "sandbox-internal-proxy": "brokk-sandbox-internal-proxy",
  decision: "brokk-decision",
};

export const METRICS: readonly Metric[] = [
  // Phase 1
  {
    name: "brokk.http.requests",
    kind: "counter",
    attributes: ["http.method", "http.route", "http.status_code"],
    process: "core",
    phase: 1,
  },
  {
    name: "brokk.http.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["http.route"],
    process: "core",
    phase: 1,
  },
  {
    name: "brokk.db.pool.in_use",
    kind: "gauge",
    attributes: [],
    process: "core",
    phase: 1,
  },
  // Phase 2
  {
    name: "brokk.line.connected",
    kind: "gauge",
    attributes: [],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.last_exchange_age",
    kind: "gauge",
    unit: "s",
    attributes: [],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.events_received",
    kind: "counter",
    attributes: ["event.kind", "chat.kind"],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.store_delay",
    kind: "histogram",
    unit: "ms",
    attributes: ["chat.kind"],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.heartbeats",
    kind: "counter",
    attributes: ["outcome"],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.media_downloads",
    kind: "counter",
    attributes: ["outcome"],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.media_bytes",
    kind: "histogram",
    unit: "By",
    attributes: [],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.purged_files",
    kind: "counter",
    attributes: [],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.logins",
    kind: "counter",
    attributes: ["outcome"],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.line.blocked_writes",
    kind: "counter",
    attributes: [],
    process: "line",
    phase: 2,
  },
  {
    name: "brokk.integration.heartbeat_age",
    kind: "gauge",
    unit: "s",
    attributes: ["integration"],
    process: "core",
    phase: 2,
  },
  {
    name: "brokk.integration.connected",
    kind: "gauge",
    attributes: ["integration"],
    process: "core",
    phase: 2,
  },
  {
    name: "brokk.integration.calls",
    kind: "counter",
    attributes: ["integration", "read.name", "outcome"],
    process: "core",
    phase: 2,
  },
  {
    name: "brokk.integration.call_duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["integration", "read.name"],
    process: "core",
    phase: 2,
  },
  // Phase 3
  {
    name: "brokk.queue.length",
    kind: "gauge",
    attributes: ["run.origin"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.queue.wait",
    kind: "histogram",
    unit: "ms",
    attributes: ["run.origin"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.runs",
    kind: "counter",
    attributes: ["run.origin", "outcome"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.run.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["run.origin", "outcome"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.run.model_time",
    kind: "histogram",
    unit: "ms",
    attributes: ["run.origin"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.run.tokens",
    kind: "histogram",
    attributes: ["run.origin", "direction"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.run.messages",
    kind: "histogram",
    attributes: ["run.origin"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.run.deadline_stops",
    kind: "counter",
    attributes: ["run.origin"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.tool.calls",
    kind: "counter",
    attributes: ["tool.name", "outcome"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.tool.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["tool.name"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.tool.refused",
    kind: "counter",
    attributes: ["tool.name", "reason"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.schedules.paused",
    kind: "gauge",
    attributes: ["kind"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.timers.skipped",
    kind: "counter",
    attributes: [],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.requests",
    kind: "gauge",
    attributes: ["request.kind", "request.state"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.requests.answer_time",
    kind: "histogram",
    unit: "s",
    attributes: ["request.kind", "request.state"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.checkpoints",
    kind: "counter",
    attributes: ["outcome", "checkpoint.cause"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.checkpoint.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["outcome", "checkpoint.cause"],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.reply.first_text",
    kind: "histogram",
    unit: "ms",
    attributes: [],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.harness.up",
    kind: "gauge",
    attributes: [],
    process: "core",
    phase: 3,
  },
  {
    name: "brokk.harness.cleanup_failures",
    kind: "counter",
    attributes: ["error.type"],
    process: "core",
    phase: 3,
  },
  // Phase 4
  {
    name: "brokk.memory.pages",
    kind: "gauge",
    attributes: ["memory.scope"],
    process: "core",
    phase: 4,
  },
  {
    name: "brokk.memory.writes",
    kind: "counter",
    attributes: ["memory.scope", "run.origin", "outcome"],
    process: "core",
    phase: 4,
  },
  {
    name: "brokk.memory.search.duration",
    kind: "histogram",
    unit: "ms",
    attributes: [],
    process: "core",
    phase: 4,
  },
  {
    name: "brokk.memory.search.results",
    kind: "histogram",
    attributes: [],
    process: "core",
    phase: 4,
  },
  {
    name: "brokk.memory.index.chars",
    kind: "histogram",
    attributes: [],
    process: "core",
    phase: 4,
  },
  {
    name: "brokk.memory.index.truncated",
    kind: "counter",
    attributes: [],
    process: "core",
    phase: 4,
  },
  // Phase 5
  {
    name: "brokk.proposals.executions",
    kind: "counter",
    attributes: ["proposal.action", "action.outcome"],
    process: "core",
    phase: 5,
  },
  {
    name: "brokk.proposals.execute.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["proposal.action"],
    process: "core",
    phase: 5,
  },
  {
    name: "brokk.proposals.attempts",
    kind: "histogram",
    attributes: ["proposal.action"],
    process: "core",
    phase: 5,
  },
  {
    name: "brokk.caldav.reachable",
    kind: "gauge",
    attributes: [],
    process: "core",
    phase: 5,
  },
  {
    name: "brokk.caldav.requests",
    kind: "counter",
    attributes: ["caldav.method", "caldav.status"],
    process: "caldav",
    phase: 5,
  },
  {
    name: "brokk.caldav.request.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["caldav.method"],
    process: "caldav",
    phase: 5,
  },
  {
    name: "brokk.caldav.radicale_up",
    kind: "gauge",
    attributes: [],
    process: "caldav",
    phase: 5,
  },
  // Phase 6
  {
    name: "brokk.views",
    kind: "counter",
    attributes: ["outcome", "view.reason"],
    process: "core",
    phase: 6,
  },
  {
    name: "brokk.view_images",
    kind: "counter",
    attributes: ["outcome"],
    process: "core",
    phase: 6,
  },
  {
    name: "brokk.view_images.bytes",
    kind: "histogram",
    unit: "By",
    attributes: [],
    process: "core",
    phase: 6,
  },
  {
    name: "brokk.pushes",
    kind: "counter",
    attributes: ["push.kind", "outcome"],
    process: "core",
    phase: 6,
  },
  {
    name: "brokk.push.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["push.kind"],
    process: "core",
    phase: 6,
  },
  {
    name: "brokk.push.subscriptions",
    kind: "gauge",
    attributes: [],
    process: "core",
    phase: 6,
  },
  // Phase 7
  {
    name: "brokk.sandbox.starts",
    kind: "counter",
    attributes: ["sandbox.cause", "outcome"],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.sandbox.start.duration",
    kind: "histogram",
    unit: "s",
    attributes: ["sandbox.cause"],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.sandbox.running",
    kind: "gauge",
    attributes: ["sandbox.status"],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.sandbox.stops",
    kind: "counter",
    attributes: ["sandbox.stop_reason"],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.sandbox.views.open",
    kind: "gauge",
    attributes: [],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.sandbox.view.duration",
    kind: "histogram",
    unit: "s",
    attributes: [],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.sandbox.waiting_runs",
    kind: "gauge",
    attributes: [],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.opensandbox.calls",
    kind: "counter",
    attributes: ["opensandbox.op", "outcome"],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.opensandbox.call.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["opensandbox.op"],
    process: "core",
    phase: 7,
  },
  {
    name: "brokk.sandbox_internal_proxy.requests",
    kind: "counter",
    attributes: ["proxy.outcome"],
    process: "sandbox-internal-proxy",
    phase: 7,
  },
  {
    name: "brokk.sandbox_internal_proxy.connections",
    kind: "gauge",
    attributes: [],
    process: "sandbox-internal-proxy",
    phase: 7,
  },
  {
    name: "brokk.sandbox_internal_proxy.connection.duration",
    kind: "histogram",
    unit: "s",
    attributes: [],
    process: "sandbox-internal-proxy",
    phase: 7,
  },
  // Phase 8
  {
    name: "brokk.retention.runs",
    kind: "counter",
    attributes: ["outcome"],
    process: "core",
    phase: 8,
  },
  {
    name: "brokk.retention.rows",
    kind: "counter",
    attributes: ["retention.step"],
    process: "core",
    phase: 8,
  },
  {
    name: "brokk.retention.last_success",
    kind: "gauge",
    unit: "s",
    attributes: [],
    process: "core",
    phase: 8,
  },
  // Phase 13
  {
    name: "brokk.watch.checks",
    kind: "counter",
    attributes: ["outcome"],
    process: "core",
    phase: 13,
  },
  {
    name: "brokk.watch.items",
    kind: "counter",
    attributes: ["outcome"],
    process: "core",
    phase: 13,
  },
  {
    name: "brokk.watch.decision_time",
    kind: "histogram",
    unit: "ms",
    attributes: [],
    process: "core",
    phase: 13,
  },
  {
    name: "brokk.decision.requests",
    kind: "counter",
    attributes: ["outcome"],
    process: "decision",
    phase: 13,
  },
  {
    name: "brokk.decision.duration",
    kind: "histogram",
    unit: "ms",
    attributes: ["outcome"],
    process: "decision",
    phase: 13,
  },
  {
    name: "brokk.decision.tokens",
    kind: "counter",
    attributes: [],
    process: "decision",
    phase: 13,
  },
];

const UNIT_SUFFIX: Readonly<Record<MetricUnit, string>> = {
  ms: "milliseconds",
  s: "seconds",
  By: "bytes",
};

/** An OpenTelemetry attribute name as a Prometheus label: dots to underscores. */
export function prometheusLabel(attribute: string): string {
  return attribute.replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * The Prometheus name of a metric (for a histogram, the base name without
 * `_bucket`, `_sum` or `_count`). Dots become underscores; the unit's suffix
 * is added when a unit is declared and the name does not already end in it
 * (as OpenTelemetry's Prometheus translator does, so `brokk.line.media_bytes`
 * stays `brokk_line_media_bytes`); counters end in `_total`.
 */
export function prometheusName(metric: Metric): string {
  let name = metric.name.replace(/[^a-zA-Z0-9_]/g, "_");
  if (metric.unit !== undefined) {
    const suffix = UNIT_SUFFIX[metric.unit];
    if (!name.split("_").includes(suffix)) name = `${name}_${suffix}`;
  }
  if (metric.kind === "counter") name = `${name}_total`;
  return name;
}

/** Every series name Prometheus holds for a metric. */
export function prometheusSeries(metric: Metric): readonly string[] {
  const base = prometheusName(metric);
  if (metric.kind === "histogram") {
    return [`${base}_bucket`, `${base}_sum`, `${base}_count`];
  }
  return [base];
}

/** The Prometheus labels a metric's series may carry. */
export function prometheusLabels(metric: Metric): readonly string[] {
  const labels = metric.attributes.map(prometheusLabel);
  const common = ["job", "instance"];
  return metric.kind === "histogram"
    ? [...labels, ...common, "le"]
    : [...labels, ...common];
}

/** The catalogue row for an OpenTelemetry name, or undefined. */
export function metricByName(name: string): Metric | undefined {
  return METRICS.find((m) => m.name === name);
}

/** The catalogue rows a process defines. */
export function metricsOf(process: MetricProcess): readonly Metric[] {
  return METRICS.filter((m) => m.process === process);
}

/** Every Prometheus series name brokk's metrics produce, to the metric. */
export function seriesIndex(): ReadonlyMap<string, Metric> {
  const index = new Map<string, Metric>();
  for (const metric of METRICS) {
    for (const series of prometheusSeries(metric)) index.set(series, metric);
  }
  return index;
}
