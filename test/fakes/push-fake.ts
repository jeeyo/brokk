// A Web Push service, for tests and the local stack (Phase 6 addendum,
// "Test fakes"). It never decrypts: it records the request's headers and
// the body's length, and keeps the raw body in memory only for a test in
// the same process (never in its log route).
//
//   POST /push/{id}     201; records { id, at, ttl, urgency, topic,
//                       contentEncoding, vapid, bodyBytes }; 410 after /fake/gone
//   POST /fake/gone     { id }: that id answers 410 from now on
//   GET  /fake/log      the records
//   POST /fake/reset    no records, no gone ids
//
// Run directly (imports only Node's own modules):
//   PUSH_FAKE_PORT=9093 node push-fake.ts
// PUSH_FAKE_HOST defaults to 127.0.0.1.

import type { Server } from "node:http";
import { serveHandler } from "./serve.ts";

export interface PushRecord {
  id: string;
  at: string;
  status: number;
  ttl: string | null;
  urgency: string | null;
  topic: string | null;
  contentEncoding: string | null;
  /** `Authorization` is present and uses the `vapid` scheme. */
  vapid: boolean;
  bodyBytes: number;
}

export interface PushFake {
  records: PushRecord[];
  /** Raw encrypted bodies, by record index: for tests in this process only. */
  bodies: Uint8Array[];
  handle(request: Request): Promise<Response>;
  reset(): void;
  listen(port: number, host?: string): Promise<Server>;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

export function createPushFake(): PushFake {
  const records: PushRecord[] = [];
  const bodies: Uint8Array[] = [];
  const gone = new Set<string>();

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "GET" && path === "/fake/log") return json(records);
    if (request.method === "POST" && path === "/fake/reset") {
      records.length = 0;
      bodies.length = 0;
      gone.clear();
      return json({ ok: true });
    }
    if (request.method === "POST" && path === "/fake/gone") {
      const body = (await request.json().catch(() => null)) as {
        id?: unknown;
      } | null;
      if (typeof body?.id !== "string")
        return json({ error: "bad_input" }, 400);
      gone.add(body.id);
      return json({ ok: true });
    }
    const match = /^\/push\/([A-Za-z0-9_-]{1,100})$/.exec(path);
    if (request.method === "POST" && match) {
      const id = match[1] as string;
      const raw = new Uint8Array(await request.arrayBuffer());
      const status = gone.has(id) ? 410 : 201;
      const auth = request.headers.get("authorization");
      records.push({
        id,
        at: new Date().toISOString(),
        status,
        ttl: request.headers.get("ttl"),
        urgency: request.headers.get("urgency"),
        topic: request.headers.get("topic"),
        contentEncoding: request.headers.get("content-encoding"),
        vapid: auth !== null && /^vapid /i.test(auth),
        bodyBytes: raw.length,
      });
      bodies.push(raw);
      return new Response(null, { status });
    }
    return json({ error: "not_found" }, 404);
  }

  return {
    records,
    bodies,
    handle,
    reset() {
      records.length = 0;
      bodies.length = 0;
      gone.clear();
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
  const port = Number(process.env["PUSH_FAKE_PORT"] ?? 9093);
  const host = process.env["PUSH_FAKE_HOST"] ?? "127.0.0.1";
  await createPushFake().listen(port, host);
  process.stdout.write(`push-fake: listening on ${host}:${port}\n`);
}
