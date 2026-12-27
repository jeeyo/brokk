// The split proxy inside a brokk sandbox (Phase 7 addendum, change 3).
//
// Chromium takes no proxy password in --proxy-server, and the shell's
// https_proxy cannot say "only for one domain". So the browser and the shell
// send everything here, on 127.0.0.1:3128, and this proxy splits it:
//
//   * CONNECT to a host that equals $BROKK_INTERNAL_DOMAIN or ends with
//     "." + it: forwarded to $BROKK_SANDBOX_INTERNAL_PROXY_URL as a CONNECT with
//     Proxy-Authorization: Basic base64("sandbox:" + $BROKK_SANDBOX_INTERNAL_PROXY_TOKEN).
//     The internal proxy checks the token and the bot's list.
//   * Any other CONNECT, and plain http:// requests: opened directly, as the
//     sandbox could anyway (its network policy is the rule).
//
// It logs nothing: no host, no address, no error text. Node's own modules
// only.

import http from "node:http";
import net from "node:net";

const LISTEN_HOST = "127.0.0.1";
const LISTEN_PORT = Number(process.env.BROKK_SPLIT_PROXY_PORT ?? 3128);
const HEAD_LIMIT = 16 * 1024;

const internalDomain = (process.env.BROKK_INTERNAL_DOMAIN ?? "").trim().toLowerCase();
const token = process.env.BROKK_SANDBOX_INTERNAL_PROXY_TOKEN ?? "";
const internalProxy = parseProxyUrl(process.env.BROKK_SANDBOX_INTERNAL_PROXY_URL ?? "");

function parseProxyUrl(value) {
  if (!value) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== "http:") return null;
    return { host: u.hostname, port: Number(u.port || 80) };
  } catch {
    return null;
  }
}

/** "host:port" from a CONNECT target; null when it is not one. */
export function parseTarget(target) {
  const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(target ?? "");
  if (!m) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  return { host: m[1].toLowerCase(), port };
}

export function isInternalHost(host, domain = internalDomain) {
  if (!domain) return false;
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === domain || h.endsWith("." + domain);
}

function refuse(socket, status, reason) {
  if (socket.writable) socket.end(`HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  else socket.destroy();
}

function pipeBoth(a, b) {
  a.pipe(b);
  b.pipe(a);
  const close = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", close);
  b.on("error", close);
  a.on("close", close);
  b.on("close", close);
}

function connectDirect(client, head, target) {
  const upstream = net.connect(target.port, target.host);
  upstream.once("connect", () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    pipeBoth(client, upstream);
  });
  upstream.once("error", () => refuse(client, 502, "Bad Gateway"));
}

function connectInternal(client, head, target) {
  if (!internalProxy || !token) return refuse(client, 502, "Bad Gateway");
  const upstream = net.connect(internalProxy.port, internalProxy.host);
  const auth = Buffer.from(`sandbox:${token}`).toString("base64");
  let buffered = Buffer.alloc(0);
  let done = false;
  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf("\r\n\r\n");
    if (end === -1) {
      if (buffered.length > HEAD_LIMIT) {
        done = true;
        upstream.destroy();
        refuse(client, 502, "Bad Gateway");
      }
      return;
    }
    done = true;
    upstream.off("data", onData);
    const statusLine = buffered.subarray(0, buffered.indexOf("\r\n")).toString("latin1");
    const m = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine);
    const status = m ? Number(m[1]) : 502;
    if (status !== 200) {
      upstream.destroy();
      // Pass the internal proxy's refusal on (407, 403, 429, 502), without a body.
      return refuse(client, m ? status : 502, m ? (m[2] ?? "Refused").replace(/[\r\n]/g, "") : "Bad Gateway");
    }
    const rest = buffered.subarray(end + 4);
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (rest.length) client.write(rest);
    if (head.length) upstream.write(head);
    pipeBoth(client, upstream);
  };
  upstream.once("connect", () => {
    const hostPort = `${target.host}:${target.port}`;
    upstream.write(
      `CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`,
    );
  });
  upstream.on("data", onData);
  upstream.once("error", () => {
    if (!done) refuse(client, 502, "Bad Gateway");
    else client.destroy();
  });
  upstream.once("close", () => {
    if (!done) refuse(client, 502, "Bad Gateway");
  });
}

const HOP_HEADERS = new Set([
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
]);

export function createSplitProxy() {
  const server = http.createServer((req, res) => {
    // A plain http:// request through the proxy: the URL is absolute.
    let url;
    try {
      url = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== "http:") {
      res.writeHead(400).end();
      return;
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_HEADERS.has(k.toLowerCase()) && v !== undefined) headers[k] = v;
    }
    const upstream = http.request(
      { host: url.hostname, port: Number(url.port || 80), method: req.method, path: url.pathname + url.search, headers },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  server.on("connect", (req, client, head) => {
    client.on("error", () => client.destroy());
    const target = parseTarget(req.url);
    if (!target) return refuse(client, 400, "Bad Request");
    if (isInternalHost(target.host)) connectInternal(client, head, target);
    else connectDirect(client, head, target);
  });
  server.on("clientError", (_err, socket) => refuse(socket, 400, "Bad Request"));
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createSplitProxy().listen(LISTEN_PORT, LISTEN_HOST);
}
