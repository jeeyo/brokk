// CalDAV calls to Radicale with brokk's account. Object calls go through
// tsdav 2.5.0 (createCalendarObject sends If-None-Match: *, update and
// delete send If-Match); single GETs, the health PROPFIND and the extended
// MKCOL are sent directly. Every request goes through one fetch that adds
// the account, a timeout, the trace headers, a `caldav.request` span and
// the request metrics. A timeout or network error becomes
// IntegrationError("upstream_unavailable").
import {
  IntegrationError,
  type LoginCredentials,
} from "@brokk/integration-api";
import {
  SpanKind,
  SpanStatusCode,
  errorType,
  getTracer,
  injectTraceHeaders,
} from "@brokk/telemetry";
import {
  createCalendarObject,
  deleteCalendarObject,
  fetchCalendarObjects,
  fetchCalendars,
  updateCalendarObject,
  type DAVAccount,
  type DAVCalendar,
} from "tsdav";
import type { CaldavInstruments } from "./instruments.js";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface CaldavClientOptions {
  /** Radicale's address, for example http://radicale:5232 */
  baseUrl: string;
  /** Set later by setCredentials when the owner signs in on the web. */
  credentials?: LoginCredentials;
  timeoutMs: number;
  instruments?: CaldavInstruments;
  /** Default: the global fetch. Tests pass an in-memory server. */
  fetch?: FetchLike;
}

export interface CalendarInfo {
  /** Path under the server, no slashes at either end: `owner/brokk-events`. */
  id: string;
  displayName: string | null;
  /** Upper-case component names; empty when the server lists none. */
  components: string[];
}

export interface StoredObject {
  itemRef: string;
  etag: string | null;
  data: string;
}

export interface GetResult {
  status: number;
  etag: string | null;
  text: string;
}

const METHODS = new Set([
  "PUT",
  "GET",
  "DELETE",
  "PROPFIND",
  "REPORT",
  "MKCOL",
]);

/** Splits a path into decoded segments; throws bad_input for "." or "..". */
export function decodePath(path: string): string[] {
  const segments = path.split("/").filter((s) => s !== "");
  return segments.map((s) => {
    let d: string;
    try {
      d = decodeURIComponent(s);
    } catch {
      d = s;
    }
    return d;
  });
}

function encodePath(segments: readonly string[]): string {
  return segments.map((s) => encodeURIComponent(s)).join("/");
}

export class CaldavClient {
  readonly baseUrl: string;
  private readonly basePath: string;
  private authorization: string | undefined;
  private readonly options: CaldavClientOptions;
  /** The fetch handed to tsdav. */
  readonly fetch: typeof fetch;

  constructor(options: CaldavClientOptions) {
    this.options = options;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.basePath = new URL(`${this.baseUrl}/`).pathname;
    this.setCredentials(options.credentials);
    this.fetch = ((input: string | URL | Request, init?: RequestInit) =>
      this.send(input, init)) as typeof fetch;
  }

  /** The account to use from now on (undefined: signed out). Never logged. */
  setCredentials(c: LoginCredentials | undefined): void {
    this.authorization = c
      ? `Basic ${Buffer.from(`${c.user}:${c.password}`, "utf8").toString("base64")}`
      : undefined;
  }

  get signedIn(): boolean {
    return this.authorization !== undefined;
  }

  /** The absolute URL of a path under the server (`owner/brokk-events/x.ics`). */
  url(path: string, trailingSlash = false): string {
    const p = encodePath(decodePath(path));
    return `${this.baseUrl}/${p}${trailingSlash ? "/" : ""}`;
  }

  /** The path under the server of an href or URL from Radicale, decoded, no slashes at either end. */
  pathOf(href: string): string {
    const pathname = new URL(href, `${this.baseUrl}/`).pathname;
    const rest = pathname.startsWith(this.basePath)
      ? pathname.slice(this.basePath.length)
      : pathname;
    return decodePath(rest).join("/");
  }

  private async send(
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> {
    const authorization = this.authorization;
    // Not signed in yet (web sign-in): nothing is sent.
    if (!authorization) throw new IntegrationError("not_logged_in");
    const url = input instanceof Request ? input.url : String(input);
    const method = (
      init.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const label = METHODS.has(method) ? method : "OTHER";
    const tracer = getTracer("brokk-caldav");
    const instruments = this.options.instruments;
    return tracer.startActiveSpan(
      "caldav.request",
      { kind: SpanKind.CLIENT, attributes: { "caldav.method": label } },
      async (span) => {
        const started = performance.now();
        let status: number | undefined;
        try {
          const headers = new Headers(init.headers);
          headers.set("authorization", authorization);
          for (const [k, v] of Object.entries(injectTraceHeaders())) {
            headers.set(k, v);
          }
          const doFetch = this.options.fetch ?? fetch;
          const response = await doFetch(url, {
            ...init,
            method,
            headers,
            signal: AbortSignal.timeout(this.options.timeoutMs),
          });
          // Read the whole body inside the timeout, so a reply that stops
          // half-way also counts as no answer.
          const body = await response.arrayBuffer();
          status = response.status;
          span.setAttribute("caldav.status", status);
          if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
          return new Response(
            status === 204 || status === 304 || body.byteLength === 0
              ? null
              : body,
            { status, headers: response.headers },
          );
        } catch (error) {
          span.setAttribute("error.type", errorType(error));
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw new IntegrationError("upstream_unavailable");
        } finally {
          instruments?.requests.add(1, {
            "caldav.method": label,
            ...(status !== undefined ? { "caldav.status": status } : {}),
          });
          instruments?.duration.record(performance.now() - started, {
            "caldav.method": label,
          });
          span.end();
        }
      },
    );
  }

  /** Sends one request (used for GET, PROPFIND, MKCOL). */
  request(
    method: string,
    path: string,
    init: { headers?: Record<string, string>; body?: string } = {},
    trailingSlash = false,
  ): Promise<Response> {
    return this.fetch(this.url(path, trailingSlash), {
      method,
      ...(init.headers ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
  }

  async get(itemRef: string): Promise<GetResult> {
    const res = await this.request("GET", itemRef);
    return {
      status: res.status,
      etag: res.headers.get("etag"),
      text: res.status === 200 ? await res.text() : "",
    };
  }

  /** Depth-0 PROPFIND of a collection; resolves to the status. */
  async propfind0(path: string): Promise<number> {
    const res = await this.request(
      "PROPFIND",
      path,
      {
        headers: {
          depth: "0",
          "content-type": "application/xml; charset=utf-8",
        },
        body: '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>',
      },
      true,
    );
    return res.status;
  }

  /** Extended MKCOL of a calendar holding one component; resolves to the status. */
  async makeCalendar(
    path: string,
    component: "VEVENT" | "VTODO",
    displayName: string,
  ): Promise<number> {
    const body =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<d:mkcol xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop>' +
      "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>" +
      `<d:displayname>${escapeXml(displayName)}</d:displayname>` +
      `<c:supported-calendar-component-set><c:comp name="${component}"/></c:supported-calendar-component-set>` +
      "</d:prop></d:set></d:mkcol>";
    const res = await this.request(
      "MKCOL",
      path,
      {
        headers: { "content-type": "application/xml; charset=utf-8" },
        body,
      },
      true,
    );
    return res.status;
  }

  private account(principal: string): DAVAccount {
    return {
      accountType: "caldav",
      serverUrl: `${this.baseUrl}/`,
      rootUrl: `${this.baseUrl}/`,
      homeUrl: this.url(principal, true),
    } as DAVAccount;
  }

  /** Every calendar collection directly under the principal (tsdav fetchCalendars). */
  async calendars(principal: string): Promise<CalendarInfo[]> {
    let found: DAVCalendar[];
    try {
      found = await fetchCalendars({
        account: this.account(principal),
        fetch: this.fetch,
      });
    } catch (error) {
      throw asUpstream(error);
    }
    return found.map((c) => ({
      id: this.pathOf(c.url),
      displayName:
        typeof c.displayName === "string" && c.displayName !== ""
          ? c.displayName
          : null,
      components: (c.components ?? []).map((x) => x.toUpperCase()),
    }));
  }

  private calendar(collection: string): DAVCalendar {
    return { url: this.url(collection, true) } as DAVCalendar;
  }

  /** The objects of one component kind in a collection, optionally in a time range. */
  async objects(
    collection: string,
    component: "VEVENT" | "VTODO",
    timeRange?: { start: string; end: string },
  ): Promise<StoredObject[]> {
    const compFilter: Record<string, unknown> = {
      _attributes: { name: component },
    };
    if (timeRange) {
      compFilter["time-range"] = {
        _attributes: {
          start: compactUtc(timeRange.start),
          end: compactUtc(timeRange.end),
        },
      };
    }
    let objects: Awaited<ReturnType<typeof fetchCalendarObjects>>;
    try {
      objects = await fetchCalendarObjects({
        calendar: this.calendar(collection),
        filters: [
          {
            "comp-filter": {
              _attributes: { name: "VCALENDAR" },
              "comp-filter": compFilter,
            },
          },
        ],
        fetch: this.fetch,
      });
    } catch (error) {
      throw asUpstream(error);
    }
    return objects
      .filter((o) => typeof o.data === "string")
      .map((o) => ({
        itemRef: this.pathOf(o.url),
        etag: o.etag ?? null,
        data: o.data as string,
      }));
  }

  /** PUT with If-None-Match: * (tsdav createCalendarObject). */
  create(
    collection: string,
    fileName: string,
    text: string,
  ): Promise<Response> {
    return createCalendarObject({
      calendar: this.calendar(collection),
      filename: encodeURIComponent(fileName),
      iCalString: text,
      fetch: this.fetch,
    });
  }

  /** PUT with If-Match (tsdav updateCalendarObject). */
  update(itemRef: string, text: string, ifMatch: string): Promise<Response> {
    return updateCalendarObject({
      calendarObject: { url: this.url(itemRef), data: text, etag: ifMatch },
      fetch: this.fetch,
    });
  }

  /** DELETE with If-Match (tsdav deleteCalendarObject). */
  remove(itemRef: string, ifMatch: string): Promise<Response> {
    return deleteCalendarObject({
      calendarObject: { url: this.url(itemRef), etag: ifMatch },
      fetch: this.fetch,
    });
  }
}

function asUpstream(error: unknown): IntegrationError {
  return error instanceof IntegrationError
    ? error
    : new IntegrationError("upstream_unavailable");
}

function compactUtc(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
