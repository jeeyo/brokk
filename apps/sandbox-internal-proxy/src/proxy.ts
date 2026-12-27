// The internal proxy server (Phase 7 addendum, "The internal proxy"). Node's http
// server, plain HTTP inside the cluster, plus GET /healthz. For each
// CONNECT: port 443 only, a valid hostname, a token of a starting or ready
// sandbox, a hostname on that bot's list; then one TCP connection to the
// configured upstream (Traefik) and nowhere else. The requested hostname is
// never resolved: the sandbox's TLS session carries it to Traefik, which
// routes by it. Answers carry no body beyond the status line's reason.

import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import {
  errorType,
  getLogger,
  getTracer,
  SpanKind,
  type Span,
} from "@brokk/telemetry";
import {
  hashToken,
  listed,
  parseTarget,
  tokenOf,
  type AccessLookup,
  type Outcome,
} from "./access.js";
import type { ProxyInstruments } from "./instruments.js";

const log = getLogger("sandbox-internal-proxy");

export const MAX_PER_TOKEN = 32;
export const IDLE_MS = 10 * 60_000;
export const HEAD_TIMEOUT_MS = 10_000;

const STATUS: Record<Exclude<Outcome, "allowed">, [number, string]> = {
  no_token: [407, "Proxy Authentication Required"],
  unknown_token: [407, "Proxy Authentication Required"],
  not_listed: [403, "Forbidden"],
  bad_port: [403, "Forbidden"],
  bad_request: [400, "Bad Request"],
  upstream_failed: [502, "Bad Gateway"],
  too_many: [429, "Too Many Requests"],
};

export interface InternalProxyOptions {
  lookup: AccessLookup;
  upstream: { host: string; port: number };
  instruments?: ProxyInstruments;
  idleMs?: number;
  maxPerToken?: number;
  /** Health: true when the database answers. */
  healthy?: () => Promise<boolean>;
  /** Tests: opens the upstream connection; it emits "connect" or "error". Default net.connect. */
  dial?: (host: string, port: number) => Duplex;
}

export interface InternalProxy {
  server: http.Server;
  open(): number;
  /** One CONNECT, as the server's "connect" event runs it (tests call it directly). */
  connect(
    req: Pick<http.IncomingMessage, "url" | "headers">,
    client: Duplex,
    head: Buffer,
  ): Promise<void>;
}

function refuse(socket: Duplex, outcome: Exclude<Outcome, "allowed">): void {
  const [code, reason] = STATUS[outcome];
  const auth =
    code === 407 ? 'Proxy-Authenticate: Basic realm="brokk"\r\n' : "";
  socket.end(
    `HTTP/1.1 ${code} ${reason}\r\n${auth}Content-Length: 0\r\nConnection: close\r\n\r\n`,
  );
}

export function createInternalProxy(o: InternalProxyOptions): InternalProxy {
  const perToken = new Map<string, number>();
  let openCount = 0;
  const idleMs = o.idleMs ?? IDLE_MS;
  const max = o.maxPerToken ?? MAX_PER_TOKEN;
  o.instruments?.openWith(() => openCount);

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      const ok = (await o.healthy?.().catch(() => false)) ?? true;
      res.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok }));
      return;
    }
    res.writeHead(405, { "content-length": "0", connection: "close" });
    res.end();
  });
  server.headersTimeout = HEAD_TIMEOUT_MS;
  server.requestTimeout = HEAD_TIMEOUT_MS;

  const connect = (
    req: Pick<http.IncomingMessage, "url" | "headers">,
    client: Duplex,
    head: Buffer,
  ): Promise<void> => {
    const span = getTracer("sandbox-internal-proxy").startSpan(
      "proxy.connect",
      {
        kind: SpanKind.SERVER,
      },
    );
    client.on("error", () => client.destroy());
    return handle(req, client, head, span);
  };
  server.on(
    "connect",
    (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
      void connect(req, client, head);
    },
  );

  function finish(span: Span, outcome: Outcome, botId?: string): void {
    span.setAttribute("proxy.outcome", outcome);
    if (botId) span.setAttribute("bot.id", botId);
    span.end();
    o.instruments?.request(outcome);
    if (outcome !== "allowed")
      log.info("proxy.refused", {
        "proxy.outcome": outcome,
        ...(botId ? { "bot.id": botId } : {}),
      });
  }

  async function handle(
    req: Pick<http.IncomingMessage, "url" | "headers">,
    client: Duplex,
    head: Buffer,
    span: Span,
  ): Promise<void> {
    const target = parseTarget(req.url);
    if ("refused" in target) {
      refuse(client, target.refused);
      return finish(span, target.refused);
    }
    const token = tokenOf(req.headers["proxy-authorization"]);
    if (!token) {
      refuse(client, "no_token");
      return finish(span, "no_token");
    }
    const hash = hashToken(token);
    let access;
    try {
      access = await o.lookup(hash);
    } catch (err) {
      log.warn("proxy.lookup_failed", { "error.type": errorType(err) });
      refuse(client, "upstream_failed");
      return finish(span, "upstream_failed");
    }
    if (!access) {
      refuse(client, "unknown_token");
      return finish(span, "unknown_token");
    }
    if (!listed(access, target.host)) {
      refuse(client, "not_listed");
      return finish(span, "not_listed", access.botId);
    }
    const key = hash.toString("hex");
    const n = perToken.get(key) ?? 0;
    if (n >= max) {
      refuse(client, "too_many");
      return finish(span, "too_many", access.botId);
    }
    perToken.set(key, n + 1);
    openCount++;
    const opened = Date.now();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      openCount--;
      const left = (perToken.get(key) ?? 1) - 1;
      if (left <= 0) perToken.delete(key);
      else perToken.set(key, left);
      o.instruments?.connectionClosed((Date.now() - opened) / 1000);
    };

    const up = o.dial
      ? o.dial(o.upstream.host, o.upstream.port)
      : net.connect(o.upstream.port, o.upstream.host);
    let connected = false;
    up.once("connect", () => {
      connected = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) up.write(head);
      up.pipe(client);
      client.pipe(up);
      finish(span, "allowed", access.botId);
    });
    up.on("error", () => {
      if (!connected) {
        refuse(client, "upstream_failed");
        finish(span, "upstream_failed", access.botId);
      }
      up.destroy();
      client.destroy();
      release();
    });
    const idle = (s: Duplex) => {
      if (s instanceof net.Socket)
        s.setTimeout(idleMs, () => {
          up.destroy();
          client.destroy();
        });
    };
    idle(up);
    idle(client);
    up.on("close", () => {
      client.destroy();
      release();
    });
    client.on("close", () => {
      up.destroy();
      release();
    });
  }

  return { server, open: () => openCount, connect };
}
