// An in-memory stand-in for Radicale, enough for tsdav and brokk-caldav's
// flows: PROPFIND, MKCOL, REPORT (calendar-query and calendar-multiget),
// GET, PUT with If-None-Match and If-Match, DELETE with If-Match, and the
// no-uid-conflict check. Only brokk's two collections are writable, as the
// rights file says. Tests only; the real server is tested in
// radicale.test.ts.
import type { AppSettings } from "./app.js";

export const TEST_TOKEN = "ab".repeat(32);
export const ZONE = "Asia/Bangkok";

export const SETTINGS: AppSettings = {
  apiToken: TEST_TOKEN,
  radicaleUrl: "http://radicale.example.test",
  eventsCollection: "brokk-events",
  tasksCollection: "brokk-tasks",
  timeoutMs: 500,
  healthSeconds: 30,
  timeZone: ZONE,
};

/**
 * The local stack's delegated account: `brokk` works under `/owner/`
 * (radicale/rights). In production each user works under their own.
 */
export const OWNER_PRINCIPAL = (): string => "owner";

/** brokk's account on the fake (any password works there). */
export const CREDENTIALS = { user: "brokk", password: "test-only" };

interface StoredItem {
  text: string;
  etag: string;
}

interface Collection {
  displayName: string | null;
  components: string[];
  items: Map<string, StoredItem>;
}

/** "lost": carried out, then the answer never comes (as the slow proxy's drop_reply). */
export type Fault = "network" | "hang" | "lost" | { status: number };

export interface FakeRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function uidOf(text: string): string | null {
  const m = /^UID:(.*)$/m.exec(text.replace(/\r\n[ \t]/g, ""));
  return m?.[1]?.trim() ?? null;
}

export class FakeRadicale {
  readonly collections = new Map<string, Collection>();
  readonly requests: FakeRequest[] = [];
  /** Collections brokk may write (the rights file's [brokk-collections]). */
  writable = new Set(["owner/brokk-events", "owner/brokk-tasks"]);
  /** Principals that exist (each a user's `/<user>/`). */
  principals = new Set(["owner"]);
  /** Faults for the next matching requests, by method ("*" for any). */
  private faults: { method: string; fault: Fault }[] = [];
  /** When set, every request fails as a network error. */
  down = false;
  private counter = 0;

  /** Adds a calendar the owner made (brokk reads it only). */
  addCalendar(id: string, components: string[], displayName: string | null) {
    this.collections.set(id, { displayName, components, items: new Map() });
  }

  /** Stores an item as another client would (no checks). Returns its ETag. */
  putRaw(itemRef: string, text: string): string {
    const i = itemRef.lastIndexOf("/");
    const c = this.collections.get(itemRef.slice(0, i));
    if (!c) throw new Error("no collection");
    const etag = `"e${++this.counter}"`;
    c.items.set(itemRef.slice(i + 1), { text, etag });
    return etag;
  }

  item(itemRef: string): StoredItem | undefined {
    const i = itemRef.lastIndexOf("/");
    return this.collections
      .get(itemRef.slice(0, i))
      ?.items.get(itemRef.slice(i + 1));
  }

  removeRaw(itemRef: string): void {
    const i = itemRef.lastIndexOf("/");
    this.collections
      .get(itemRef.slice(0, i))
      ?.items.delete(itemRef.slice(i + 1));
  }

  fail(method: string, fault: Fault, times = 1): void {
    for (let n = 0; n < times; n++) this.faults.push({ method, fault });
  }

  /** The fetch to give brokk-caldav. */
  readonly fetch = async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const path = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, "");
    this.requests.push({ method, path, headers });
    if (this.down) throw new TypeError("fetch failed");
    const fi = this.faults.findIndex(
      (f) => f.method === method || f.method === "*",
    );
    if (fi >= 0) {
      const fault = (this.faults.splice(fi, 1)[0] as { fault: Fault }).fault;
      if (fault === "network") throw new TypeError("fetch failed");
      if (fault === "lost") {
        const body = typeof init.body === "string" ? init.body : "";
        this.answer(method, path, headers, body);
      }
      if (fault === "hang" || fault === "lost") {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("timeout", "TimeoutError")),
          );
        });
      }
      return new Response(null, { status: fault.status });
    }
    const body = typeof init.body === "string" ? init.body : "";
    return this.answer(method, path, headers, body);
  };

  private multistatus(responses: string[]): Response {
    return new Response(
      `<?xml version="1.0" encoding="utf-8"?>\n<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${responses.join("")}</multistatus>`,
      {
        status: 207,
        headers: { "content-type": "text/xml; charset=utf-8" },
      },
    );
  }

  private collectionResponse(id: string, c: Collection): string {
    const comps = c.components.map((n) => `<C:comp name="${n}"/>`).join("");
    return (
      `<response><href>/${id}/</href><propstat><prop>` +
      `<resourcetype><collection/><C:calendar/></resourcetype>` +
      (c.displayName !== null
        ? `<displayname>${xmlEscape(c.displayName)}</displayname>`
        : "") +
      (comps
        ? `<C:supported-calendar-component-set>${comps}</C:supported-calendar-component-set>`
        : "") +
      `</prop><status>HTTP/1.1 200 OK</status></propstat></response>`
    );
  }

  private itemResponse(
    id: string,
    name: string,
    it: StoredItem,
    data: boolean,
  ) {
    return (
      `<response><href>/${id}/${encodeURIComponent(name)}</href><propstat><prop>` +
      `<getetag>${xmlEscape(it.etag)}</getetag>` +
      (data ? `<C:calendar-data>${xmlEscape(it.text)}</C:calendar-data>` : "") +
      `</prop><status>HTTP/1.1 200 OK</status></propstat></response>`
    );
  }

  private answer(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: string,
  ): Response {
    const segments = path.split("/").filter((s) => s !== "");
    if (method === "PROPFIND") {
      const principal = segments[0];
      if (
        segments.length === 1 &&
        principal &&
        this.principals.has(principal)
      ) {
        const self = `<response><href>/${principal}/</href><propstat><prop><resourcetype><collection/><principal/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>`;
        if (headers["depth"] === "0") return this.multistatus([self]);
        const out = [self];
        for (const [id, c] of this.collections) {
          if (id.startsWith(`${principal}/`))
            out.push(this.collectionResponse(id, c));
        }
        return this.multistatus(out);
      }
      const c = this.collections.get(path);
      if (!c) return new Response(null, { status: 404 });
      if (body.includes("supported-report-set")) {
        return this.multistatus([
          `<response><href>/${path}/</href><propstat><prop><resourcetype><collection/><C:calendar/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat></response>`,
        ]);
      }
      return this.multistatus([this.collectionResponse(path, c)]);
    }
    if (method === "MKCOL") {
      if (this.collections.has(path))
        return new Response(null, { status: 405 });
      if (!this.writable.has(path)) return new Response(null, { status: 403 });
      const name = /<d:displayname>([^<]*)<\/d:displayname>/.exec(body)?.[1];
      const comps = [...body.matchAll(/<c:comp name="([A-Z]+)"\/>/g)].map(
        (m) => m[1] ?? "",
      );
      this.addCalendar(path, comps, name ?? null);
      return new Response(null, { status: 201 });
    }
    if (method === "REPORT") {
      const c = this.collections.get(path);
      if (!c) return new Response(null, { status: 404 });
      const wantData = body.includes("calendar-data");
      if (body.includes("calendar-multiget")) {
        const hrefs = [...body.matchAll(/<d:href>([^<]*)<\/d:href>/g)].map(
          (m) => decodeURIComponent(m[1] ?? ""),
        );
        const out: string[] = [];
        for (const h of hrefs) {
          const name = h.slice(h.lastIndexOf("/") + 1);
          const it = c.items.get(name);
          if (it) out.push(this.itemResponse(path, name, it, true));
        }
        return this.multistatus(out);
      }
      const comp = body.includes('name="VTODO"') ? "VTODO" : "VEVENT";
      const out: string[] = [];
      for (const [name, it] of c.items) {
        if (it.text.includes(`BEGIN:${comp}`)) {
          out.push(this.itemResponse(path, name, it, wantData));
        }
      }
      return this.multistatus(out);
    }
    const collectionId = segments.slice(0, -1).join("/");
    const name = segments.at(-1) ?? "";
    const c = this.collections.get(collectionId);
    if (method === "GET") {
      const it = c?.items.get(name);
      if (!it) return new Response(null, { status: 404 });
      return new Response(it.text, {
        status: 200,
        headers: { etag: it.etag, "content-type": "text/calendar" },
      });
    }
    if (method === "PUT") {
      if (!c) return new Response(null, { status: 409 });
      if (!this.writable.has(collectionId)) {
        return new Response(null, { status: 403 });
      }
      const existing = c.items.get(name);
      const ifNoneMatch = headers["if-none-match"];
      const ifMatch = headers["if-match"];
      if (ifNoneMatch === "*" && existing) {
        return new Response(null, { status: 412 });
      }
      if (ifMatch !== undefined && (!existing || existing.etag !== ifMatch)) {
        return new Response(null, { status: 412 });
      }
      const uid = uidOf(body);
      for (const [other, it] of c.items) {
        if (other !== name && uidOf(it.text) === uid) {
          return new Response(null, { status: 409 });
        }
      }
      const etag = `"e${++this.counter}"`;
      c.items.set(name, { text: body, etag });
      return new Response(null, {
        status: existing ? 204 : 201,
        headers: { etag },
      });
    }
    if (method === "DELETE") {
      if (!c) return new Response(null, { status: 404 });
      if (!this.writable.has(collectionId)) {
        return new Response(null, { status: 403 });
      }
      const existing = c.items.get(name);
      if (!existing) return new Response(null, { status: 404 });
      const ifMatch = headers["if-match"];
      if (ifMatch !== undefined && existing.etag !== ifMatch) {
        return new Response(null, { status: 412 });
      }
      c.items.delete(name);
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 405 });
  }
}
