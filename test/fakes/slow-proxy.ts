// An HTTP proxy in front of one upstream (the local stack's Radicale) that
// can delay or drop requests by rule, for brokk-caldav's "the answer was
// lost" and timeout tests.
//
// Control routes, never forwarded, no token:
//   POST /__proxy/rules   ProxyRule[]  replaces the rules
//   POST /__proxy/reset                no rules, empty log
//   GET  /__proxy/log                  ProxyLogEntry[]
// The log holds method, path, action and status only, never a body.
//
// Run directly (imports only Node's own modules):
//   SLOW_PROXY_UPSTREAM=http://radicale:5232 SLOW_PROXY_PORT=5233 node slow-proxy.ts
// SLOW_PROXY_HOST defaults to 0.0.0.0.

import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";

export const PROXY_ACTIONS = [
  "pass",
  "delay", // wait delayMs, then forward
  "drop_reply", // forward, wait for the upstream's full answer, then close the client's connection without answering
  "drop_request", // close the client's connection without forwarding
  "status", // answer `status` without forwarding
] as const;
export type ProxyAction = (typeof PROXY_ACTIONS)[number];

export interface ProxyRule {
  /** Exact, for example "PUT". */
  method?: string;
  /** A regular expression on the path. */
  path?: string;
  action: ProxyAction;
  delayMs?: number;
  status?: number;
  /** Apply to this many matching requests, then stop (default: always). */
  times?: number;
}

export interface ProxyLogEntry {
  at: string;
  method: string;
  path: string;
  action: ProxyAction;
  upstreamStatus: number | null;
}

export interface SlowProxy {
  handle(req: IncomingMessage, res: ServerResponse): void;
  setRules(rules: ProxyRule[]): void;
  /** No rules, empty log. */
  reset(): void;
  log(): ProxyLogEntry[];
  listen(port: number, host?: string): Promise<Server>;
}

const CONTROL = "/__proxy/";
const MAX_BODY = 16 * 1024 * 1024;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
  "content-length",
]);

/** Checks a rule list from the control route; null when it is not one. */
export function parseRules(value: unknown): ProxyRule[] | null {
  if (!Array.isArray(value)) return null;
  const out: ProxyRule[] = [];
  for (const r of value as unknown[]) {
    if (typeof r !== "object" || r === null || Array.isArray(r)) return null;
    const o = r as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      if (
        !["method", "path", "action", "delayMs", "status", "times"].includes(k)
      )
        return null;
    }
    if (!(PROXY_ACTIONS as readonly unknown[]).includes(o["action"]))
      return null;
    const rule: ProxyRule = { action: o["action"] as ProxyAction };
    if (o["method"] !== undefined) {
      if (typeof o["method"] !== "string" || o["method"] === "") return null;
      rule.method = o["method"].toUpperCase();
    }
    if (o["path"] !== undefined) {
      if (typeof o["path"] !== "string") return null;
      try {
        new RegExp(o["path"]);
      } catch {
        return null;
      }
      rule.path = o["path"];
    }
    if (o["delayMs"] !== undefined) {
      const d = o["delayMs"];
      if (typeof d !== "number" || !Number.isInteger(d) || d < 0 || d > 600_000)
        return null;
      rule.delayMs = d;
    }
    if (o["status"] !== undefined) {
      const s = o["status"];
      if (typeof s !== "number" || !Number.isInteger(s) || s < 200 || s > 599)
        return null;
      rule.status = s;
    }
    if (o["times"] !== undefined) {
      const t = o["times"];
      if (typeof t !== "number" || !Number.isInteger(t) || t < 1) return null;
      rule.times = t;
    }
    if (rule.action === "status" && rule.status === undefined) return null;
    out.push(rule);
  }
  return out;
}

interface Live {
  rule: ProxyRule;
  left: number;
}

/** The rule set: the first matching rule with uses left applies. */
export class RuleSet {
  private live: Live[] = [];

  set(rules: ProxyRule[]): void {
    this.live = rules.map((rule) => ({
      rule,
      left: rule.times ?? Number.POSITIVE_INFINITY,
    }));
  }

  /** The rule for a request, counting one use; undefined means pass. */
  take(method: string, path: string): ProxyRule | undefined {
    for (const l of this.live) {
      if (l.left <= 0) continue;
      if (l.rule.method !== undefined && l.rule.method !== method) continue;
      if (l.rule.path !== undefined && !new RegExp(l.rule.path).test(path))
        continue;
      l.left--;
      return l.rule;
    }
    return undefined;
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("too_large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

interface UpstreamAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

function forward(
  upstream: URL,
  method: string,
  url: string,
  headers: IncomingHttpHeaders,
  body: Buffer,
): Promise<UpstreamAnswer> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && !HOP_BY_HOP.has(k)) out[k] = v;
  }
  out["content-length"] = String(body.length);
  const base = upstream.pathname.replace(/\/+$/, "");
  const send = upstream.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const r = send(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port,
        method,
        path: `${base}${url}`,
        headers: out,
      },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on("data", (c: Buffer) => chunks.push(c));
        answer.on("end", () =>
          resolve({
            status: answer.statusCode ?? 502,
            headers: answer.headers,
            body: Buffer.concat(chunks),
          }),
        );
        answer.on("error", reject);
      },
    );
    r.on("error", reject);
    r.end(body);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createSlowProxy(options: { upstream: string }): SlowProxy {
  const upstream = new URL(options.upstream);
  const rules = new RuleSet();
  let entries: ProxyLogEntry[] = [];

  const record = (
    method: string,
    path: string,
    action: ProxyAction,
    upstreamStatus: number | null,
  ) => {
    entries.push({
      at: new Date().toISOString(),
      method,
      path,
      action,
      upstreamStatus,
    });
  };

  async function control(
    method: string,
    path: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (path === "/__proxy/rules" && method === "POST") {
      let parsed: ProxyRule[] | null;
      try {
        parsed = parseRules(JSON.parse((await readBody(req)).toString("utf8")));
      } catch {
        parsed = null;
      }
      if (!parsed) return sendJson(res, 400, { error: "bad_rules" });
      rules.set(parsed);
      return sendJson(res, 200, { ok: true });
    }
    if (path === "/__proxy/reset" && method === "POST") {
      await readBody(req);
      reset();
      return sendJson(res, 200, { ok: true });
    }
    if (path === "/__proxy/log" && method === "GET") {
      return sendJson(res, 200, entries);
    }
    return sendJson(res, 404, { error: "not_found" });
  }

  async function run(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const url = req.url ?? "/";
    const path = new URL(url, "http://proxy.invalid").pathname;
    if (path.startsWith(CONTROL)) return control(method, path, req, res);

    const body = await readBody(req);
    const rule = rules.take(method, path);
    const action: ProxyAction = rule?.action ?? "pass";
    if (action === "drop_request") {
      record(method, path, action, null);
      res.socket?.destroy();
      return;
    }
    if (action === "status") {
      record(method, path, action, null);
      res.writeHead(rule?.status ?? 503, { "content-length": 0 });
      res.end();
      return;
    }
    if (action === "delay") await sleep(rule?.delayMs ?? 0);
    let answer: UpstreamAnswer;
    try {
      answer = await forward(upstream, method, url, req.headers, body);
    } catch {
      record(method, path, action, null);
      res.writeHead(502, { "content-length": 0 });
      res.end();
      return;
    }
    record(method, path, action, answer.status);
    if (action === "drop_reply") {
      res.socket?.destroy();
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(answer.headers)) {
      if (v !== undefined && !HOP_BY_HOP.has(k)) headers[k] = v;
    }
    headers["content-length"] = String(answer.body.length);
    res.writeHead(answer.status, headers);
    res.end(answer.body);
  }

  function handle(req: IncomingMessage, res: ServerResponse): void {
    run(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: "proxy_error" });
      else res.destroy();
    });
  }

  function reset(): void {
    rules.set([]);
    entries = [];
  }

  return {
    handle,
    setRules: (r) => rules.set(r),
    reset,
    log: () => entries.map((e) => ({ ...e })),
    listen(port, host) {
      const server = createServer(handle);
      return new Promise((resolve, reject) => {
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
  const upstream = process.env["SLOW_PROXY_UPSTREAM"];
  if (!upstream) {
    process.stderr.write("slow-proxy: SLOW_PROXY_UPSTREAM is required\n");
    process.exit(64);
  }
  const port = Number(process.env["SLOW_PROXY_PORT"] ?? 5233);
  const host = process.env["SLOW_PROXY_HOST"] ?? "0.0.0.0";
  await createSlowProxy({ upstream }).listen(port, host);
  process.stdout.write(`slow-proxy: listening on ${host}:${port}\n`);
}
