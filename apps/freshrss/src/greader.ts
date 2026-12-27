// The FreshRSS Google Reader API, read only. ClientLogin gives a token that
// is kept in memory and asked for again on a 401. A guard lets through the
// login and GETs of three read paths; every other call (edit-tag,
// mark-all-as-read, subscription/edit, ...) is refused before it is sent
// and counted (Phase 10 addendum: brokk never writes to FreshRSS).
//
// Neither the API password nor the token is ever logged or put on a span.

import type { FreshrssFeed, LoginCredentials } from "@brokk/integration-api";

export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

/** The reads the guard allows, as paths under /reader/api/0/. */
export const ALLOWED_READS = [
  "stream/contents/user/-/state/com.google/reading-list",
  "subscription/list",
  "user-info",
] as const;
export type AllowedRead = (typeof ALLOWED_READS)[number];

/** Why a call to FreshRSS failed. */
export type GreaderFailure =
  /** The user or API password was refused. */
  | "refused"
  /** No one has signed in yet (no saved credentials). */
  | "no_login"
  /** FreshRSS did not answer, or answered an error. */
  | "unavailable"
  /** The guard stopped a write. */
  | "blocked";

export class GreaderError extends Error {
  override readonly name = "GreaderError";
  constructor(readonly failure: GreaderFailure) {
    super(failure);
  }
}

export interface GreaderItem {
  id: string;
  /** Seconds. */
  published?: number;
  crawlTimeMsec?: string;
  title?: string;
  author?: string;
  canonical?: { href?: string }[];
  alternate?: { href?: string }[];
  summary?: { content?: string };
  content?: { content?: string };
  origin?: { streamId?: string; title?: string; htmlUrl?: string };
}

export interface GreaderPage {
  items: GreaderItem[];
  continuation?: string;
}

export interface GreaderOptions {
  /** Ends in /api/greader.php. */
  baseUrl: string;
  /** Set later by setCredentials when the owner signs in on the web. */
  credentials?: LoginCredentials;
  fetch?: FetchLike;
  timeoutMs?: number;
}

export class GreaderClient {
  private token: string | undefined;
  private credentials: LoginCredentials | undefined;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  /** Calls the guard refused since start. Expected 0. */
  blockedWrites = 0;

  constructor(private readonly o: GreaderOptions) {
    this.fetchFn = o.fetch ?? ((i, init) => fetch(i, init));
    this.timeoutMs = o.timeoutMs ?? 20_000;
    this.credentials = o.credentials;
  }

  /** The user name and API password to use from now on (undefined: signed out). */
  setCredentials(c: LoginCredentials | undefined): void {
    this.credentials = c;
    this.token = undefined;
  }

  get signedIn(): boolean {
    return this.credentials !== undefined;
  }

  /** The guard: only the login (POST) and the allowed reads (GET) leave. */
  private check(method: string, path: string): void {
    const login = method === "POST" && path === "/accounts/ClientLogin";
    const read =
      method === "GET" &&
      ALLOWED_READS.some((r) => path === `/reader/api/0/${r}`);
    if (!login && !read) {
      this.blockedWrites += 1;
      throw new GreaderError("blocked");
    }
  }

  private async send(
    method: "GET" | "POST",
    path: string,
    init: { query?: URLSearchParams; body?: URLSearchParams },
  ): Promise<Response> {
    this.check(method, path);
    const url = `${this.o.baseUrl}${path}${init.query ? `?${init.query.toString()}` : ""}`;
    const headers: Record<string, string> = {};
    if (this.token) headers["authorization"] = `GoogleLogin auth=${this.token}`;
    if (init.body)
      headers["content-type"] = "application/x-www-form-urlencoded";
    try {
      return await this.fetchFn(url, {
        method,
        headers,
        ...(init.body ? { body: init.body.toString() } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new GreaderError("unavailable");
    }
  }

  /** ClientLogin: keeps the token. */
  async login(): Promise<void> {
    this.token = undefined;
    const c = this.credentials;
    if (!c) throw new GreaderError("no_login");
    const res = await this.send("POST", "/accounts/ClientLogin", {
      body: new URLSearchParams({ Email: c.user, Passwd: c.password }),
    });
    if (res.status === 401 || res.status === 403) {
      throw new GreaderError("refused");
    }
    if (!res.ok) throw new GreaderError("unavailable");
    const text = await res.text();
    const auth = /^Auth=(.+)$/m.exec(text)?.[1]?.trim();
    if (!auth) throw new GreaderError("refused");
    this.token = auth;
  }

  /** A GET of an allowed read, logging in first or again after a 401. */
  private async get<T>(read: AllowedRead, query: URLSearchParams): Promise<T> {
    if (!this.token) await this.login();
    let res = await this.send("GET", `/reader/api/0/${read}`, { query });
    if (res.status === 401) {
      await this.login();
      res = await this.send("GET", `/reader/api/0/${read}`, { query });
    }
    if (res.status === 401 || res.status === 403) {
      throw new GreaderError("refused");
    }
    if (!res.ok) throw new GreaderError("unavailable");
    try {
      return (await res.json()) as T;
    } catch {
      throw new GreaderError("unavailable");
    }
  }

  /**
   * One page of the reading list (read and unread), oldest first, of
   * articles crawled after `newerThanSec`.
   */
  async readingList(
    newerThanSec: number,
    continuation?: string,
    count = 100,
  ): Promise<GreaderPage> {
    const q = new URLSearchParams({
      output: "json",
      n: String(count),
      ot: String(Math.floor(newerThanSec)),
      r: "o",
    });
    if (continuation) q.set("c", continuation);
    const page = await this.get<GreaderPage>(
      "stream/contents/user/-/state/com.google/reading-list",
      q,
    );
    return {
      items: Array.isArray(page.items) ? page.items : [],
      ...(typeof page.continuation === "string" && page.continuation
        ? { continuation: page.continuation }
        : {}),
    };
  }

  /** Every feed the owner follows. */
  async subscriptions(): Promise<FreshrssFeed[]> {
    const out = await this.get<{
      subscriptions?: {
        id?: string;
        title?: string;
        url?: string;
        htmlUrl?: string;
        categories?: { label?: string }[];
      }[];
    }>("subscription/list", new URLSearchParams({ output: "json" }));
    return (out.subscriptions ?? []).flatMap((s) =>
      typeof s.id === "string"
        ? [
            {
              id: s.id,
              title: s.title ?? s.id,
              url: s.url ?? null,
              siteUrl: s.htmlUrl ?? null,
              categories: (s.categories ?? []).flatMap((c) =>
                typeof c.label === "string" ? [c.label] : [],
              ),
            },
          ]
        : [],
    );
  }
}
