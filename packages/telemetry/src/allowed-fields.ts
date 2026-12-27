// The span, log and metric field names that may be exported, and the filter
// that drops every other field. Message text has no name here: telemetry
// carries ids, counts, durations, names of tools and states only.
//
// Adding a name is a change to this file and is listed in that phase's
// addendum.
import type { AnyValue, Attributes } from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import type {
  LogRecordExporter,
  ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";

export const ALLOWED_FIELDS = [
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
  // Phase 2 (brokk-phase-2-addendum.md, "Telemetry").
  "event.kind",
  "chat.kind",
  "read.name",
  "login.state",
  "service.state",
  "delay_ms",
  "inserted",
  "bytes",
  "gap_s",
  // Phase 3 (brokk-phase-3-addendum.md, "Telemetry").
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
  "watch.id",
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
  // Phase 4 (brokk-phase-4-addendum.md, "Telemetry").
  "memory.scope",
  "memory.page_id",
  "memory.marked",
  "results",
  // Phase 5 (brokk-phase-5-addendum.md, "Telemetry").
  "proposal.action",
  "item.kind",
  "attempt",
  "caldav.status",
  "caldav.method",
  "action.outcome",
  // Phase 6 (brokk-phase-6-addendum.md, "Telemetry").
  "view.id",
  "view.reason",
  "components",
  "push.kind",
  "push.status",
  "subscription.id",
  "image.type",
  // Phase 7 (brokk-phase-7-addendum.md, "Telemetry").
  "sandbox.status",
  "sandbox.cause",
  "sandbox.stop_reason",
  "opensandbox.op",
  "proxy.outcome",
  "exit_code",
  "waits",
  // Phase 8 (brokk-phase-8-addendum.md, "The metrics catalogue").
  "retention.step",
  "model_ms",
  // Phase 11 (brokk-phase-11-multi-user.md, "Observability"): the user's
  // id (a uuid), never a name; an integration's account is this id.
  "user.id",
  // What a conversation checkpoint was written for: `reply` or `background`.
  "checkpoint.cause",
] as const;

export type AllowedField = (typeof ALLOWED_FIELDS)[number];
export type FieldValue = string | number | boolean;
export type Fields = Partial<Record<AllowedField, FieldValue>>;

const allowed: ReadonlySet<string> = new Set(ALLOWED_FIELDS);

export function isAllowedField(name: string): name is AllowedField {
  return allowed.has(name);
}

/** A copy of `fields` with every name not on the list, and every non-scalar value, removed. */
export function filterFields(
  fields: Readonly<Record<string, unknown>>,
): Fields {
  const out: Fields = {};
  for (const [name, value] of Object.entries(fields)) {
    if (!isAllowedField(name)) continue;
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      out[name] = value;
    }
  }
  return out;
}

/** A copy of OpenTelemetry attributes with every name not on the list removed. */
export function filterAttributes(
  attributes: Attributes | undefined,
): Attributes {
  const out: Attributes = {};
  if (!attributes) return out;
  for (const [name, value] of Object.entries(attributes)) {
    if (isAllowedField(name)) out[name] = value;
  }
  return out;
}

/** Log event names, which are also the log body. */
export const EVENT_NAME_PATTERN = /^[a-z][a-z0-9_.]*$/;
export const INVALID_EVENT_NAME = "invalid_event_name";

export function safeEventName(name: unknown): string {
  return typeof name === "string" &&
    name.length <= 100 &&
    EVENT_NAME_PATTERN.test(name)
    ? name
    : INVALID_EVENT_NAME;
}

function filterSpan(span: ReadableSpan): ReadableSpan {
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    // The status code stays; its free-text message does not.
    status: { code: span.status.code },
    attributes: filterAttributes(span.attributes),
    links: span.links.map((link) => ({
      ...link,
      attributes: filterAttributes(link.attributes),
    })),
    events: span.events.map((event) => ({
      time: event.time,
      name: event.name,
      attributes: filterAttributes(event.attributes),
      droppedAttributesCount: event.droppedAttributesCount ?? 0,
    })),
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

function filterLogRecord(record: ReadableLogRecord): ReadableLogRecord {
  const body: AnyValue = safeEventName(record.body);
  return {
    hrTime: record.hrTime,
    hrTimeObserved: record.hrTimeObserved,
    spanContext: record.spanContext,
    severityText: record.severityText,
    severityNumber: record.severityNumber,
    body,
    eventName:
      record.eventName === undefined
        ? undefined
        : safeEventName(record.eventName),
    resource: record.resource,
    instrumentationScope: record.instrumentationScope,
    attributes: filterAttributes(record.attributes),
    droppedAttributesCount: record.droppedAttributesCount,
  };
}

/** Wraps an exporter so spans, span events and links keep only allowed attributes, and status messages are dropped. */
export class FilteringSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    try {
      this.inner.export(spans.map(filterSpan), resultCallback);
    } catch (error) {
      resultCallback({ code: ExportResultCode.FAILED, error: error as Error });
    }
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  async forceFlush(): Promise<void> {
    await this.inner.forceFlush?.();
  }
}

/** Wraps an exporter so log records keep only allowed attributes and a well-formed event name as body. */
export class FilteringLogRecordExporter implements LogRecordExporter {
  constructor(private readonly inner: LogRecordExporter) {}

  export(
    logs: ReadableLogRecord[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    try {
      this.inner.export(logs.map(filterLogRecord), resultCallback);
    } catch (error) {
      resultCallback({ code: ExportResultCode.FAILED, error: error as Error });
    }
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush();
  }
}
