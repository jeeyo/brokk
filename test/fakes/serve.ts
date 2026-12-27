// Serves the fakes' fetch-style handlers over node:http.

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";

/** Serves a fetch-style handler (Request -> Response) over node:http. */
export function serveHandler(
  handle: (request: Request) => Promise<Response>,
  base: () => string,
): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const run = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v))
          for (const item of v) headers.append(k, item);
      }
      const hasBody =
        req.method !== "GET" && req.method !== "HEAD" && chunks.length > 0;
      const response = await handle(
        new Request(new URL(req.url ?? "/", base()), {
          method: req.method ?? "GET",
          headers,
          ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      const out: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        out[key] = value;
      });
      res.writeHead(response.status, out);
      if (!response.body) {
        res.end();
        return;
      }
      // Stop reading (and tell the handler's stream) when the client goes
      // away, so a slow scripted reply sees the interrupt.
      const reader = response.body.getReader();
      res.once("close", () => {
        if (!res.writableFinished) void reader.cancel().catch(() => {});
      });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    };
    run().catch(() => {
      if (!res.headersSent)
        res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "server_error" }));
    });
  });
}
