// Stands in for the sandbox system (OpenSandbox) and the Kubernetes claim
// calls, for tests and the local stack (Phase 7 addendum, "Test fakes").
// It speaks brokk's own
// backend shape, not OpenSandbox's.
//
// A pretend sandbox is `starting` for `startDelayMs` (default 200), then
// `ready`. Its exec answers the sandbox helper's commands from a script:
// `ready` exits 0; `fetch` answers a page; `shell` answers a script entry or
// the built-in `write <name> <text>` / `read <name>` against a per-claim
// file map (so files outlast a stop and a start). Its screen is a WebSocket
// speaking RFB 3.8 with security type None and a 64x48 framebuffer of one
// colour: the still picture.
//
// It never logs env values, URLs, commands or page text; /fake/log has
// operations and ids only.
//
// Run directly: SANDBOX_FAKE_PORT=9093 node sandbox-fake.ts
// (SANDBOX_FAKE_HOST defaults to 0.0.0.0).

import { gunzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { serveHandler } from "./serve.ts";

export const SCREEN_WIDTH = 64;
export const SCREEN_HEIGHT = 48;
/** The still picture's colour, #2f6fdf. */
export const SCREEN_RGB = [0x2f, 0x6f, 0xdf] as const;

export interface FakePage {
  status?: number;
  title?: string;
  text?: string;
  links?: { text: string; href: string }[];
  /** Final address after redirects; default the requested one. */
  url?: string;
}
export interface FakeShell {
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
}
export interface FakeScript {
  fetch?: Record<string, FakePage | { error: string }>;
  shell?: Record<string, FakeShell | { error: string }>;
}

export interface FakeSandbox {
  id: string;
  botId: string;
  claimName: string;
  image: string;
  /** Kept for a test in this process (the proxy token); never logged. */
  env: Record<string, string>;
  status: "starting" | "ready";
  readyAt: number;
}

export interface FakeLogEntry {
  at: string;
  op:
    | "create"
    | "kill"
    | "renew"
    | "exec"
    | "screen"
    | "claim_create"
    | "claim_delete";
  id?: string;
  botId?: string;
  claimName?: string;
}

export interface SandboxFake {
  sandboxes: Map<string, FakeSandbox>;
  claims: Set<string>;
  files: Map<string, Map<string, string>>;
  log: FakeLogEntry[];
  script: FakeScript;
  handle(request: Request): Promise<Response>;
  reset(): void;
  listen(port: number, host?: string): Promise<Server>;
  /** Open screen connections, for tests. */
  screens(): number;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** The helper's `--input` argument, decoded. */
function decodeInput(command: string): Record<string, unknown> | undefined {
  const m = /--input\s+([A-Za-z0-9+/=]+)/.exec(command);
  if (!m?.[1]) return undefined;
  try {
    return JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined;
  }
}

export function createSandboxFake(
  options: { startDelayMs?: number } = {},
): SandboxFake {
  let startDelayMs = options.startDelayMs ?? 200;
  let failNext = false;
  const sandboxes = new Map<string, FakeSandbox>();
  const claims = new Set<string>();
  const files = new Map<string, Map<string, string>>();
  const log: FakeLogEntry[] = [];
  const openScreens = new Set<WebSocket>();
  const fake: SandboxFake = {
    sandboxes,
    claims,
    files,
    log,
    script: {},
    handle,
    reset,
    listen,
    screens: () => openScreens.size,
  };

  const note = (e: Omit<FakeLogEntry, "at">) =>
    log.push({ at: new Date().toISOString(), ...e });

  function statusOf(s: FakeSandbox): "starting" | "ready" {
    if (s.status === "starting" && Date.now() >= s.readyAt) s.status = "ready";
    return s.status;
  }

  function reset(): void {
    sandboxes.clear();
    claims.clear();
    files.clear();
    log.length = 0;
    fake.script = {};
    startDelayMs = options.startDelayMs ?? 200;
    failNext = false;
    for (const ws of openScreens) ws.terminate();
  }

  function exec(s: FakeSandbox, command: string): Record<string, unknown> {
    const verb = /brokk-sandbox\s+(\w+)/.exec(command)?.[1];
    if (verb === "ready")
      return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    const input = decodeInput(command);
    const line = (v: unknown) => ({
      exitCode: 0,
      stdout: `${JSON.stringify(v)}\n`,
      stderr: "",
      timedOut: false,
    });
    if (verb === "fetch" && input) {
      const url = String(input["url"] ?? "");
      const p = fake.script.fetch?.[url];
      if (p && "error" in p) return line({ error: p.error });
      return line({
        url: p?.url ?? url,
        status: p?.status ?? 200,
        title: p?.title ?? "Fake page",
        text: p?.text ?? `Fake page for ${url}`,
        links: p?.links ?? [],
      });
    }
    if (verb === "put" && input) {
      // An attached file's piece (sandbox/files.ts): kept as text under
      // uploads/<name>, readable with the shell's `read`.
      let map = files.get(s.claimName);
      if (!map) {
        map = new Map();
        files.set(s.claimName, map);
      }
      const raw = Buffer.from(String(input["data"] ?? ""), "base64");
      const data = input["gzip"] === true ? gunzipSync(raw) : raw;
      const key = `uploads/${String(input["name"] ?? "")}`;
      const before = input["append"] === true ? (map.get(key) ?? "") : "";
      const text = before + data.toString("utf8");
      map.set(key, text);
      return line({ size: Buffer.byteLength(text) });
    }
    if (verb === "shell" && input) {
      const cmd = String(input["command"] ?? "");
      const scripted = fake.script.shell?.[cmd];
      if (scripted && "error" in scripted)
        return line({ error: scripted.error });
      if (scripted)
        return line({
          exitCode: scripted.exitCode ?? 0,
          stdout: scripted.stdout ?? "",
          stderr: scripted.stderr ?? "",
          timedOut: scripted.timedOut ?? false,
        });
      let map = files.get(s.claimName);
      if (!map) {
        map = new Map();
        files.set(s.claimName, map);
      }
      const w = /^write\s+(\S+)\s+([\s\S]*)$/.exec(cmd);
      if (w?.[1] !== undefined) {
        map.set(w[1], w[2] ?? "");
        return line({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
      }
      const r = /^read\s+(\S+)$/.exec(cmd);
      if (r?.[1] !== undefined) {
        const v = map.get(r[1]);
        return line(
          v === undefined
            ? {
                exitCode: 1,
                stdout: "",
                stderr: "no such file",
                timedOut: false,
              }
            : { exitCode: 0, stdout: v, stderr: "", timedOut: false },
        );
      }
      return line({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
    }
    return { exitCode: 2, stdout: "", stderr: "", timedOut: false };
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const p = url.pathname;
    const body = async (): Promise<Record<string, unknown>> => {
      try {
        return (await request.json()) as Record<string, unknown>;
      } catch {
        return {};
      }
    };

    // Kubernetes claim calls.
    const claimPath =
      /^\/api\/v1\/namespaces\/([^/]+)\/persistentvolumeclaims(?:\/([^/]+))?$/.exec(
        p,
      );
    if (claimPath) {
      const name = claimPath[2] ? decodeURIComponent(claimPath[2]) : undefined;
      if (request.method === "POST" && !name) {
        const b = await body();
        const n = (b["metadata"] as { name?: string } | undefined)?.name;
        if (!n) return json(400, { kind: "Status", code: 400 });
        if (claims.has(n)) return json(409, { kind: "Status", code: 409 });
        claims.add(n);
        note({ op: "claim_create", claimName: n });
        return json(201, b);
      }
      if (name && request.method === "GET")
        return claims.has(name)
          ? json(200, { metadata: { name } })
          : json(404, { kind: "Status", code: 404 });
      if (name && request.method === "DELETE") {
        if (!claims.delete(name))
          return json(404, { kind: "Status", code: 404 });
        files.delete(name);
        note({ op: "claim_delete", claimName: name });
        return json(200, { kind: "Status", status: "Success" });
      }
      return json(405, {});
    }

    if (p === "/v1/sandboxes" && request.method === "POST") {
      const b = await body();
      const claimName = String(b["claimName"] ?? "");
      if (failNext) {
        failNext = false;
        return json(500, { error: "create_failed" });
      }
      if (!claims.has(claimName)) return json(409, { error: "no_claim" });
      const s: FakeSandbox = {
        id: `sbx-${randomUUID()}`,
        botId: String(b["botId"] ?? ""),
        claimName,
        image: String(b["image"] ?? ""),
        env: (b["env"] as Record<string, string> | undefined) ?? {},
        status: "starting",
        readyAt: Date.now() + startDelayMs,
      };
      sandboxes.set(s.id, s);
      note({ op: "create", id: s.id, botId: s.botId, claimName });
      return json(201, { id: s.id });
    }
    if (p === "/v1/sandboxes" && request.method === "GET")
      return json(
        200,
        [...sandboxes.values()].map((s) => ({
          id: s.id,
          botId: s.botId,
          status: statusOf(s),
        })),
      );
    const one = /^\/v1\/sandboxes\/([^/]+)(\/renew|\/exec)?$/.exec(p);
    if (one?.[1]) {
      const id = decodeURIComponent(one[1]);
      const s = sandboxes.get(id);
      if (!one[2] && request.method === "DELETE") {
        sandboxes.delete(id);
        note({ op: "kill", id });
        for (const ws of openScreens)
          if ((ws as WebSocket & { sandboxId?: string }).sandboxId === id)
            ws.close(1000);
        return new Response(null, { status: 204 });
      }
      if (!s) return json(404, { error: "not_found" });
      if (!one[2] && request.method === "GET")
        return json(200, { id: s.id, botId: s.botId, status: statusOf(s) });
      if (one[2] === "/renew" && request.method === "POST") {
        note({ op: "renew", id });
        return new Response(null, { status: 204 });
      }
      if (one[2] === "/exec" && request.method === "POST") {
        if (statusOf(s) !== "ready") return json(409, { error: "starting" });
        const b = await body();
        note({ op: "exec", id });
        return json(200, exec(s, String(b["command"] ?? "")));
      }
    }

    if (p === "/fake/delay" && request.method === "POST") {
      const b = await body();
      startDelayMs = Number(b["startDelayMs"] ?? 200);
      return json(200, { ok: true });
    }
    if (p === "/fake/fail-next-start" && request.method === "POST") {
      failNext = true;
      return json(200, { ok: true });
    }
    if (p === "/fake/script" && request.method === "POST") {
      const b = (await body()) as FakeScript;
      fake.script = {
        fetch: { ...fake.script.fetch, ...b.fetch },
        shell: { ...fake.script.shell, ...b.shell },
      };
      return json(200, { ok: true });
    }
    if (p === "/fake/log" && request.method === "GET") return json(200, log);
    if (p === "/fake/state" && request.method === "GET")
      return json(200, {
        sandboxes: [...sandboxes.values()].map((s) => ({
          id: s.id,
          botId: s.botId,
          status: statusOf(s),
        })),
        claims: [...claims],
      });
    if (p === "/fake/reset" && request.method === "POST") {
      reset();
      return json(200, { ok: true });
    }
    if (p === "/healthz") return json(200, { ok: true });
    return json(404, { error: "not_found" });
  }

  function listen(port: number, host = "0.0.0.0"): Promise<Server> {
    let base = `http://127.0.0.1:${port}`;
    const server = serveHandler(handle, () => base);
    const wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) =>
        protocols.has("binary") ? "binary" : false,
    });
    server.on(
      "upgrade",
      (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const m = /^\/v1\/sandboxes\/([^/]+)\/screen$/.exec(
          new URL(req.url ?? "/", base).pathname,
        );
        const s = m?.[1] ? sandboxes.get(decodeURIComponent(m[1])) : undefined;
        if (!s || statusOf(s) !== "ready") {
          socket.end("HTTP/1.1 409 Conflict\r\nconnection: close\r\n\r\n");
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          (ws as WebSocket & { sandboxId?: string }).sandboxId = s.id;
          note({ op: "screen", id: s.id });
          openScreens.add(ws);
          ws.on("close", () => openScreens.delete(ws));
          serveRfb(ws);
        });
      },
    );
    server.on("close", () => {
      for (const ws of openScreens) ws.terminate();
      wss.close();
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        const a = server.address();
        if (a && typeof a === "object") base = `http://127.0.0.1:${a.port}`;
        resolve(server);
      });
    });
  }

  return fake;
}

// ---------------------------------------------------------------- RFB 3.8

interface PixelFormat {
  bpp: number;
  bigEndian: boolean;
  rMax: number;
  gMax: number;
  bMax: number;
  rShift: number;
  gShift: number;
  bShift: number;
}

const SERVER_FORMAT: PixelFormat = {
  bpp: 32,
  bigEndian: false,
  rMax: 255,
  gMax: 255,
  bMax: 255,
  rShift: 16,
  gShift: 8,
  bShift: 0,
};

function frame(pf: PixelFormat): Buffer {
  const bytes = pf.bpp / 8;
  const header = Buffer.alloc(16);
  header.writeUInt8(0, 0); // FramebufferUpdate
  header.writeUInt16BE(1, 2); // one rectangle
  header.writeUInt16BE(0, 4);
  header.writeUInt16BE(0, 6);
  header.writeUInt16BE(SCREEN_WIDTH, 8);
  header.writeUInt16BE(SCREEN_HEIGHT, 10);
  header.writeInt32BE(0, 12); // raw
  const [r, g, b] = SCREEN_RGB;
  const v =
    (Math.round((r * pf.rMax) / 255) << pf.rShift) |
    (Math.round((g * pf.gMax) / 255) << pf.gShift) |
    (Math.round((b * pf.bMax) / 255) << pf.bShift);
  const px = Buffer.alloc(bytes);
  if (bytes === 4) {
    if (pf.bigEndian) px.writeUInt32BE(v >>> 0, 0);
    else px.writeUInt32LE(v >>> 0, 0);
  } else if (bytes === 2) {
    if (pf.bigEndian) px.writeUInt16BE(v & 0xffff, 0);
    else px.writeUInt16LE(v & 0xffff, 0);
  } else px.writeUInt8(v & 0xff, 0);
  const pixels = Buffer.alloc(SCREEN_WIDTH * SCREEN_HEIGHT * bytes);
  for (let i = 0; i < SCREEN_WIDTH * SCREEN_HEIGHT; i++)
    px.copy(pixels, i * bytes);
  return Buffer.concat([header, pixels]);
}

function serveRfb(ws: WebSocket): void {
  let buf = Buffer.alloc(0);
  let stage: "version" | "security" | "init" | "normal" = "version";
  let pf = SERVER_FORMAT;
  let pending: NodeJS.Timeout | undefined;
  ws.on("close", () => clearTimeout(pending));
  ws.send(Buffer.from("RFB 003.008\n"));

  ws.on("message", (data: Buffer | ArrayBuffer | Buffer[]) => {
    const chunk = Array.isArray(data)
      ? Buffer.concat(data)
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data);
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (stage === "version") {
        if (buf.length < 12) return;
        buf = buf.subarray(12);
        stage = "security";
        ws.send(Buffer.from([1, 1])); // one type: None
        continue;
      }
      if (stage === "security") {
        if (buf.length < 1) return;
        buf = buf.subarray(1);
        stage = "init";
        ws.send(Buffer.from([0, 0, 0, 0])); // SecurityResult OK
        continue;
      }
      if (stage === "init") {
        if (buf.length < 1) return;
        buf = buf.subarray(1);
        stage = "normal";
        const name = Buffer.from("brokk-fake");
        const init = Buffer.alloc(24);
        init.writeUInt16BE(SCREEN_WIDTH, 0);
        init.writeUInt16BE(SCREEN_HEIGHT, 2);
        init.writeUInt8(32, 4); // bits per pixel
        init.writeUInt8(24, 5); // depth
        init.writeUInt8(0, 6); // big endian
        init.writeUInt8(1, 7); // true colour
        init.writeUInt16BE(255, 8);
        init.writeUInt16BE(255, 10);
        init.writeUInt16BE(255, 12);
        init.writeUInt8(16, 14);
        init.writeUInt8(8, 15);
        init.writeUInt8(0, 16);
        init.writeUInt32BE(name.length, 20);
        ws.send(Buffer.concat([init, name]));
        continue;
      }
      if (buf.length < 1) return;
      const type = buf[0];
      let need: number;
      if (type === 0) need = 20;
      else if (type === 2) {
        if (buf.length < 4) return;
        need = 4 + 4 * buf.readUInt16BE(2);
      } else if (type === 3) need = 10;
      else if (type === 4) need = 8;
      else if (type === 5) need = 6;
      else if (type === 6) {
        if (buf.length < 8) return;
        need = 8 + buf.readUInt32BE(4);
      } else {
        // Unknown message: drop what is buffered rather than stall.
        buf = Buffer.alloc(0);
        return;
      }
      if (buf.length < need) return;
      const msg = buf.subarray(0, need);
      buf = buf.subarray(need);
      if (type === 0) {
        pf = {
          bpp: msg.readUInt8(4),
          bigEndian: msg.readUInt8(6) !== 0,
          rMax: msg.readUInt16BE(8),
          gMax: msg.readUInt16BE(10),
          bMax: msg.readUInt16BE(12),
          rShift: msg.readUInt8(14),
          gShift: msg.readUInt8(15),
          bShift: msg.readUInt8(16),
        };
      } else if (type === 3) {
        const incremental = msg.readUInt8(1) !== 0;
        const send = () => {
          if (ws.readyState === ws.OPEN) ws.send(frame(pf));
        };
        if (!incremental) send();
        else if (!pending)
          pending = setTimeout(() => {
            pending = undefined;
            send();
          }, 500);
      }
    }
  });
}

if (import.meta.main) {
  const port = Number(process.env["SANDBOX_FAKE_PORT"] ?? 9093);
  const host = process.env["SANDBOX_FAKE_HOST"] ?? "0.0.0.0";
  await createSandboxFake().listen(port, host);
  process.stdout.write(`sandbox-fake: listening on ${host}:${port}\n`);
}
