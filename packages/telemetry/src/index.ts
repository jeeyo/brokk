export {
  ALLOWED_FIELDS,
  EVENT_NAME_PATTERN,
  FilteringLogRecordExporter,
  FilteringSpanExporter,
  INVALID_EVENT_NAME,
  filterAttributes,
  filterFields,
  isAllowedField,
  safeEventName,
  type AllowedField,
  type FieldValue,
  type Fields,
} from "./allowed-fields.js";
export {
  CRASH_FLUSH_MS,
  diagLogger,
  installCrashHandlers,
  installDiagLogger,
} from "./crash.js";
export {
  instrumentNamesInSources,
  recordInstrumentNames,
} from "./instrument-names.js";
export {
  BYTE_BUCKETS,
  LONG_MS_BUCKETS,
  TOKEN_BUCKETS,
  startAtZero,
} from "./metric-shapes.js";
export { getLogger, type LogLevel, type Logger } from "./logger.js";
export {
  extractTraceContext,
  injectTraceHeaders,
  tracedFetch,
  withIncomingTrace,
} from "./propagate.js";
export {
  setupTelemetry,
  type Telemetry,
  type TelemetryOptions,
} from "./setup.js";
export { errorType, getMeter, getTracer, withSpan } from "./spans.js";

export { SpanKind, SpanStatusCode, context, trace } from "@opentelemetry/api";
export type {
  Attributes,
  Context,
  Counter,
  Histogram,
  Meter,
  ObservableGauge,
  Span,
  Tracer,
  UpDownCounter,
} from "@opentelemetry/api";
