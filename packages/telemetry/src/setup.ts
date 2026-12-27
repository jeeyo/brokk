// Starts OpenTelemetry in a process: logs, traces and metrics sent by OTLP
// over HTTP to the collector, each marked with the process name. With no
// collector address, as in tests, nothing is sent; spans still get ids so
// log lines carry a trace id.
import process from "node:process";
import { context, logs, metrics, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  SimpleLogRecordProcessor,
  type LogRecordExporter,
  type LogRecordProcessor,
} from "@opentelemetry/sdk-logs";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  createAllowListAttributesProcessor,
  type IMetricReader,
} from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";
import {
  ALLOWED_FIELDS,
  FilteringLogRecordExporter,
  FilteringSpanExporter,
} from "./allowed-fields.js";
import { installDiagLogger } from "./crash.js";
import { state } from "./state.js";

export interface TelemetryOptions {
  /** Process name, for example "brokk-core". */
  serviceName: string;
  serviceVersion?: string;
  /** Collector base address. Default: OTEL_EXPORTER_OTLP_ENDPOINT. Unset: nothing is sent. */
  endpoint?: string;
  /** Also write each log line as JSON to stdout. Default: true when nothing is exported. */
  console?: boolean;
  /** Tests only: export spans here, through the field filter. */
  spanExporter?: SpanExporter;
  /** Tests only: export log records here, through the field filter. */
  logExporter?: LogRecordExporter;
  /** Tests only: an extra metric reader. Metric attributes are filtered by a view. */
  metricReader?: IMetricReader;
  /** Metric export interval for OTLP. Default 30 seconds. */
  metricIntervalMillis?: number;
}

export interface Telemetry {
  /** True when anything is exported. */
  readonly exporting: boolean;
  /** Exports everything buffered now. */
  flush(): Promise<void>;
  /** Flushes, stops, and removes the global providers. Call on SIGTERM. */
  shutdown(): Promise<void>;
}

function signalUrl(
  endpoint: string,
  signal: "traces" | "logs" | "metrics",
): string {
  return `${endpoint.replace(/\/+$/, "")}/v1/${signal}`;
}

function disableGlobals(): void {
  trace.disable();
  logs.disable();
  metrics.disable();
  propagation.disable();
  context.disable();
}

/** Call once, first thing in main. Registers the global providers, context manager and W3C trace-context propagator. */
export function setupTelemetry(options: TelemetryOptions): Telemetry {
  const endpoint =
    options.endpoint ?? (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || undefined);
  const exporting = Boolean(
    endpoint ||
    options.spanExporter ||
    options.logExporter ||
    options.metricReader,
  );

  state.serviceName = options.serviceName;
  state.console = options.console ?? !endpoint;

  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: options.serviceName,
    ...(options.serviceVersion
      ? { [ATTR_SERVICE_VERSION]: options.serviceVersion }
      : {}),
  });

  const spanProcessors: SpanProcessor[] = [];
  const logProcessors: LogRecordProcessor[] = [];
  const readers: IMetricReader[] = [];

  if (endpoint) {
    spanProcessors.push(
      new BatchSpanProcessor({
        exporter: new FilteringSpanExporter(
          new OTLPTraceExporter({ url: signalUrl(endpoint, "traces") }),
        ),
      }),
    );
    logProcessors.push(
      new BatchLogRecordProcessor({
        exporter: new FilteringLogRecordExporter(
          new OTLPLogExporter({ url: signalUrl(endpoint, "logs") }),
        ),
      }),
    );
    readers.push(
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({
          url: signalUrl(endpoint, "metrics"),
        }),
        exportIntervalMillis: options.metricIntervalMillis ?? 30_000,
      }),
    );
  }
  if (options.spanExporter) {
    spanProcessors.push(
      new SimpleSpanProcessor({
        exporter: new FilteringSpanExporter(options.spanExporter),
      }),
    );
  }
  if (options.logExporter) {
    logProcessors.push(
      new SimpleLogRecordProcessor({
        exporter: new FilteringLogRecordExporter(options.logExporter),
      }),
    );
  }
  if (options.metricReader) readers.push(options.metricReader);

  // A second setup (tests) replaces the first.
  disableGlobals();
  // OpenTelemetry's own messages: errors only, as telemetry.export_failed.
  installDiagLogger();

  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());

  const tracerProvider = new TracerProvider({ resource, spanProcessors });
  trace.setGlobalTracerProvider(tracerProvider);

  const loggerProvider = new LoggerProvider({
    resource,
    processors: logProcessors,
  });
  logs.setGlobalLoggerProvider(loggerProvider);

  const meterProvider = new MeterProvider({
    resource,
    readers,
    // Every instrument keeps only allowed attribute names.
    views: [
      {
        instrumentName: "*",
        attributesProcessors: [
          createAllowListAttributesProcessor([...ALLOWED_FIELDS]),
        ],
      },
    ],
  });
  metrics.setGlobalMeterProvider(meterProvider);

  const flush = async (): Promise<void> => {
    await Promise.all([
      tracerProvider.forceFlush(),
      loggerProvider.forceFlush(),
      meterProvider.forceFlush(),
    ]);
  };
  state.flush = flush;

  return {
    exporting,
    flush,
    async shutdown() {
      try {
        await Promise.all([
          tracerProvider.shutdown(),
          loggerProvider.shutdown(),
          meterProvider.shutdown(),
        ]);
      } finally {
        disableGlobals();
        contextManager.disable();
        state.console = true;
        if (state.flush === flush) state.flush = undefined;
      }
    },
  };
}
