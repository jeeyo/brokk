// The internal proxy over real sockets: its HTTP server on a local port, a
// local TLS server with a self-signed certificate as the upstream, and a
// client that sends CONNECT and then speaks TLS through the tunnel with the
// internal hostname as SNI (Phase 7 addendum, "Test fakes").
//
// Needs local ports and `openssl`; skipped, with a notice, where either is
// missing (the lanes' sandbox blocks ports; the coordinator runs it).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createInternalProxy } from "./proxy.js";
import { BOT, TOKEN, basic, memoryLookup } from "./test-support.js";

function canListen(): boolean {
  try {
    execFileSync(process.execPath, [
      "-e",
      'const s=require("net").createServer().listen(0,"127.0.0.1",()=>s.close()).on("error",()=>process.exit(3))',
    ]);
    execFileSync("openssl", ["version"]);
    return true;
  } catch {
    return false;
  }
}
const enabled = canListen();
if (!enabled)
  process.stderr.write(
    "@brokk/sandbox-internal-proxy: no local ports or no openssl; the socket test is skipped.\n",
  );

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as net.AddressInfo).port),
    ),
  );
}

describe.skipIf(!enabled)("internal proxy over sockets", () => {
  let upstream: tls.Server;
  let proxyServer: net.Server;
  let proxyPort = 0;
  let cert: Buffer;
  const seen: string[] = [];

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=home.example.test",
        "-addext",
        "subjectAltName=DNS:home.example.test",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    cert = readFileSync(join(dir, "cert.pem"));
    upstream = tls.createServer(
      { key: readFileSync(join(dir, "key.pem")), cert },
      (s) => {
        seen.push(s.servername || "");
        s.on("data", (d) => s.write(`echo:${d.toString()}`));
      },
    );
    const upPort = await listen(upstream);
    const proxy = createInternalProxy({
      lookup: memoryLookup({
        [TOKEN]: { botId: BOT, hostnames: ["home.example.test"] },
      }),
      upstream: { host: "127.0.0.1", port: upPort },
    });
    proxyServer = proxy.server;
    proxyPort = await listen(proxyServer);
  });

  afterAll(async () => {
    proxyServer?.close();
    upstream?.close();
  });

  function connectRaw(
    target: string,
    auth?: string,
  ): Promise<{ head: string; socket: net.Socket }> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(proxyPort, "127.0.0.1", () => {
        socket.write(
          `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}\r\n`,
        );
      });
      let head = "";
      const onData = (d: Buffer) => {
        head += d.toString("latin1");
        if (head.includes("\r\n\r\n")) {
          socket.off("data", onData);
          resolve({ head, socket });
        }
      };
      socket.on("data", onData);
      socket.on("error", reject);
    });
  }

  it("answers /healthz", async () => {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/healthz`);
    expect(res.status).toBe(200);
    const other = await fetch(`http://127.0.0.1:${proxyPort}/`);
    expect(other.status).toBe(405);
  });

  it("refuses no token, port 80 and an unlisted hostname", async () => {
    const a = await connectRaw("home.example.test:443");
    expect(a.head).toMatch(/^HTTP\/1\.1 407 /);
    a.socket.destroy();
    const b = await connectRaw("home.example.test:80", basic(TOKEN));
    expect(b.head).toMatch(/^HTTP\/1\.1 403 /);
    b.socket.destroy();
    const c = await connectRaw("nas.example.test:443", basic(TOKEN));
    expect(c.head).toMatch(/^HTTP\/1\.1 403 /);
    c.socket.destroy();
  });

  it("accepts a listed hostname and carries a TLS session to the upstream unchanged", async () => {
    const { head, socket } = await connectRaw(
      "home.example.test:443",
      basic(TOKEN),
    );
    expect(head).toBe("HTTP/1.1 200 Connection Established\r\n\r\n");
    const secure = tls.connect({
      socket,
      servername: "home.example.test",
      ca: cert,
    });
    await new Promise<void>((r) => secure.once("secureConnect", () => r()));
    secure.write("ping");
    const reply = await new Promise<string>((r) =>
      secure.once("data", (d) => r(d.toString())),
    );
    expect(reply).toBe("echo:ping");
    expect(seen).toContain("home.example.test");
    secure.destroy();
  });
});
