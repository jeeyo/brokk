// A FreshRSS Google Reader API, for tests and the local stack (Phase 10
// addendum, "Tests"). One account; articles are added through a control
// route. Every write the real API offers answers 200 but is recorded, so a
// test can prove brokk never sent one.
//
//   POST /api/greader.php/accounts/ClientLogin     Email, Passwd -> "Auth=..."; 403 on a wrong password
//   GET  /api/greader.php/reader/api/0/subscription/list?output=json
//   GET  /api/greader.php/reader/api/0/stream/contents/user/-/state/com.google/reading-list
//        ?output=json&n&ot&r=o&c   articles crawled after `ot` (seconds), oldest first, `n` a page
//   GET  /api/greader.php/reader/api/0/user-info
//   any other /api/greader.php/... write                recorded in `writes`
//
//   POST /fake/articles   { articles: FakeArticle[] }   adds them (crawled now unless given)
//   POST /fake/password   { password }                  changes the API password
//   GET  /fake/state      { logins, writes, articles }
//   POST /fake/reset      no articles, no writes, the first password
//
// Run directly (imports only Node's own modules):
//   GREADER_FAKE_PORT=19095 node greader-fake.ts
// The account is `owner`, API password `fake-api-password` unless
// GREADER_FAKE_PASSWORD is set.

import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { serveHandler } from "./serve.ts";

export const GREADER_FAKE_USER = "owner";
export const GREADER_FAKE_PASSWORD = "fake-api-password";

export interface FakeArticle {
  /** Defaults to a new item id. */
  id?: string;
  feedId: string;
  feedTitle: string;
  title: string;
  /** HTML. */
  content: string;
  author?: string;
  url?: string;
  /** ISO; defaults to now. */
  published?: string;
  /** ms; defaults to now. */
  crawledAt?: number;
}

export interface GreaderFake {
  articles: StoredArticle[];
  writes: string[];
  logins: number;
  handle(request: Request): Promise<Response>;
  add(articles: FakeArticle[]): StoredArticle[];
  reset(): void;
  listen(port: number, host?: string): Promise<Server>;
}

export interface StoredArticle {
  id: string;
  feedId: string;
  feedTitle: string;
  title: string;
  content: string;
  author: string | undefined;
  url: string | undefined;
  published: number;
  crawledAt: number;
}

const PREFIX = "/api/greader.php";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function createGreaderFake(
  password = process.env["GREADER_FAKE_PASSWORD"] ?? GREADER_FAKE_PASSWORD,
): GreaderFake {
  const first = password;
  let current = password;
  const tokens = new Set<string>();
  const articles: StoredArticle[] = [];
  const writes: string[] = [];
  let logins = 0;

  function add(list: FakeArticle[]): StoredArticle[] {
    const added = list.map((a) => {
      const now = Date.now();
      const s: StoredArticle = {
        id:
          a.id ??
          `tag:google.com,2005:reader/item/${randomUUID().replaceAll("-", "").slice(0, 16)}`,
        feedId: a.feedId,
        feedTitle: a.feedTitle,
        title: a.title,
        content: a.content,
        author: a.author,
        url: a.url,
        published: Math.floor(
          (a.published ? Date.parse(a.published) : now) / 1000,
        ),
        crawledAt: a.crawledAt ?? now,
      };
      return s;
    });
    articles.push(...added);
    return added;
  }

  function authorized(request: Request): boolean {
    const h = request.headers.get("authorization") ?? "";
    const token = /^GoogleLogin auth=(.+)$/.exec(h)?.[1];
    return token !== undefined && tokens.has(token);
  }

  function item(a: StoredArticle) {
    return {
      id: a.id,
      crawlTimeMsec: String(a.crawledAt),
      timestampUsec: String(a.crawledAt * 1000),
      published: a.published,
      title: a.title,
      ...(a.author ? { author: a.author } : {}),
      ...(a.url
        ? { canonical: [{ href: a.url }], alternate: [{ href: a.url }] }
        : {}),
      summary: { content: a.content },
      origin: { streamId: a.feedId, title: a.feedTitle },
    };
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/fake/articles" && request.method === "POST") {
      const body = (await request.json()) as { articles?: FakeArticle[] };
      return json(200, { added: add(body.articles ?? []).map((a) => a.id) });
    }
    if (path === "/fake/password" && request.method === "POST") {
      const body = (await request.json()) as { password?: string };
      if (typeof body.password === "string") current = body.password;
      tokens.clear();
      return json(200, {});
    }
    if (path === "/fake/state" && request.method === "GET") {
      return json(200, { logins, writes, articles: articles.length });
    }
    if (path === "/fake/reset" && request.method === "POST") {
      articles.length = 0;
      writes.length = 0;
      tokens.clear();
      current = first;
      logins = 0;
      return json(200, {});
    }

    if (!path.startsWith(PREFIX)) return json(404, { error: "not_found" });
    const api = path.slice(PREFIX.length);

    if (api === "/accounts/ClientLogin" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      if (
        form.get("Email") !== GREADER_FAKE_USER ||
        form.get("Passwd") !== current
      )
        return new Response("Error=BadAuthentication\n", { status: 403 });
      logins += 1;
      const token = `${GREADER_FAKE_USER}/${randomUUID().replaceAll("-", "")}`;
      tokens.add(token);
      return new Response(`SID=${token}\nLSID=null\nAuth=${token}\n`, {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    }

    if (request.method !== "GET") {
      writes.push(api);
      return new Response("OK", { status: 200 });
    }
    if (!authorized(request))
      return new Response("Unauthorized!", { status: 401 });

    if (api === "/reader/api/0/user-info")
      return json(200, { userId: "1", userName: GREADER_FAKE_USER });
    if (api === "/reader/api/0/subscription/list") {
      const feeds = new Map<string, string>();
      for (const a of articles) feeds.set(a.feedId, a.feedTitle);
      return json(200, {
        subscriptions: [...feeds].map(([id, title]) => ({
          id,
          title,
          url: `https://feeds.example.test/${encodeURIComponent(id)}`,
          htmlUrl: "https://example.test/",
          categories: [{ id: "user/-/label/News", label: "News" }],
        })),
      });
    }
    if (
      api ===
      "/reader/api/0/stream/contents/user/-/state/com.google/reading-list"
    ) {
      const ot = Number(url.searchParams.get("ot") ?? 0) * 1000;
      const n = Math.max(
        1,
        Math.min(1000, Number(url.searchParams.get("n") ?? 20)),
      );
      const after = url.searchParams.get("c");
      const newer = articles
        .filter((a) => a.crawledAt > ot)
        .sort((x, y) => x.crawledAt - y.crawledAt || x.id.localeCompare(y.id));
      const start = after ? newer.findIndex((a) => a.id === after) + 1 : 0;
      const page = newer.slice(start, start + n);
      const next = start + n < newer.length ? page.at(-1)?.id : undefined;
      return json(200, {
        id: "user/-/state/com.google/reading-list",
        items: page.map(item),
        ...(next ? { continuation: next } : {}),
      });
    }
    // Another GET the real API has (tag/list, unread-count, ...).
    return json(200, {});
  }

  return {
    articles,
    writes,
    get logins() {
      return logins;
    },
    handle,
    add,
    reset() {
      articles.length = 0;
      writes.length = 0;
      tokens.clear();
      current = first;
      logins = 0;
    },
    listen(port, host = "127.0.0.1") {
      return new Promise((resolve, reject) => {
        const server = serveHandler(handle, () => `http://${host}:${port}`);
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve(server);
        });
      });
    },
  };
}

if (import.meta.main) {
  const port = Number(process.env["GREADER_FAKE_PORT"] ?? 19095);
  const host = process.env["GREADER_FAKE_HOST"] ?? "127.0.0.1";
  await createGreaderFake().listen(port, host);
  process.stdout.write(`greader-fake: listening on ${host}:${port}\n`);
}
