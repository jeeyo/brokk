// The structured logger every app uses. One record per event, carrying the
// current trace id. Fields are filtered to the allowed list before they are
// written anywhere, and the event name (which is also the log body) must be
// a fixed, dotted lower-case name.
import process from "node:process";
import { context, logs, SeverityNumber, trace } from "@opentelemetry/api";
import { filterFields, safeEventName, type Fields } from "./allowed-fields.js";
import { state } from "./state.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(event: string, fields?: Fields): void;
  info(event: string, fields?: Fields): void;
  warn(event: string, fields?: Fields): void;
  error(event: string, fields?: Fields): void;
}

const SEVERITY: Record<LogLevel, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

/** Writes one JSON log line to stdout; fields are filtered first. */
export function writeLogLine(
  level: LogLevel,
  scope: string,
  event: string,
  fields?: Fields,
): void {
  const active = context.active();
  const spanContext = trace.getSpanContext(active);
  const line = {
    time: new Date().toISOString(),
    level,
    service: state.serviceName,
    scope,
    event: safeEventName(event),
    ...(spanContext
      ? { trace_id: spanContext.traceId, span_id: spanContext.spanId }
      : {}),
    ...filterFields(fields ?? {}),
  };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}

/**
 * Emits one record. `alwaysConsole` also writes the stdout line when the
 * process exports (crash lines, which must be seen even if export fails).
 */
export function emitLog(
  level: LogLevel,
  scope: string,
  event: string,
  fields?: Fields,
  alwaysConsole = false,
): void {
  const name = safeEventName(event);
  const attributes = filterFields(fields ?? {});
  logs.getLogger(scope).emit({
    severityNumber: SEVERITY[level],
    severityText: level.toUpperCase(),
    body: name,
    eventName: name,
    attributes,
    context: context.active(),
  });
  if (state.console || alwaysConsole)
    writeLogLine(level, scope, name, attributes);
}

/** `scope` names the component, for example "http" or "auth". */
export function getLogger(scope: string): Logger {
  return {
    debug: (event, fields) => emitLog("debug", scope, event, fields),
    info: (event, fields) => emitLog("info", scope, event, fields),
    warn: (event, fields) => emitLog("warn", scope, event, fields),
    error: (event, fields) => emitLog("error", scope, event, fields),
  };
}
