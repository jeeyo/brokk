// The workspace endpoint (addendum, "Workspace endpoint"): brokk-core asks
// it to make each run's session directory, to check it right before the
// session starts, and to delete it when the run ends.
//
// OpenCode's read tool follows symbolic links (check C6 q06b), so a session
// directory must hold exactly what this endpoint wrote: nothing, or one
// ordinary file `conversation.md` with one link. Anything else, a link
// included, fails the check, and brokk-core starts no session.
import { timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { HarnessLog } from "./log.js";

export const CONVERSATION_FILE = "conversation.md";
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const WORKSPACE_ERRORS = {
  bad_input: 400,
  unauthorized: 401,
  not_found: 404,
  exists: 409,
  unexpected_entry: 409,
  too_large: 413,
  internal: 500,
  unavailable: 503,
} as const;
export type WorkspaceErrorCode = keyof typeof WORKSPACE_ERRORS;

export interface WorkspaceOptions {
  /** The parent of the session directories (`/work/s`). Must exist. */
  sessionsDir: string;
  /** Hex bearer token. */
  token: string;
  /** Whether OpenCode answers, for /healthz. */
  opencodeUp: () => Promise<boolean>;
  log: HarnessLog;
}

export interface Workspace {
  handle(request: Request): Promise<Response>;
  listener(req: IncomingMessage, res: ServerResponse): void;
}

function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      "cache-control": "no-store",
    },
  });
}

function fail(code: WorkspaceErrorCode, field?: string): Response {
  return json(
    WORKSPACE_ERRORS[code],
    field ? { error: code, field } : { error: code },
  );
}

function tokenMatches(header: string | null, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length));
  const expected = Buffer.from(token);
  // Compare in constant time; a length difference still compares the
  // expected token with itself so the time does not depend on the input.
  if (given.length !== expected.length) {
    timingSafeEqual(expected, expected);
    return false;
  }
  return timingSafeEqual(given, expected);
}

class BodyTooLarge extends Error {}

async function readBody(request: Request): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new BodyTooLarge();
  if (!request.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createWorkspace(options: WorkspaceOptions): Workspace {
  const { sessionsDir, token, log } = options;
  /** Run ids whose directory got a conversation file. */
  const withConversation = new Set<string>();

  const dirFor = (runId: string) => path.join(sessionsDir, runId);

  async function create(request: Request): Promise<Response> {
    let text: string;
    try {
      text = await readBody(request);
    } catch (e) {
      if (e instanceof BodyTooLarge) return fail("too_large");
      throw e;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return fail("bad_input", "body");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body))
      return fail("bad_input", "body");
    const { runId, conversation, ...rest } = body as Record<string, unknown>;
    if (Object.keys(rest).length)
      return fail("bad_input", Object.keys(rest)[0]);
    if (typeof runId !== "string" || !UUID.test(runId))
      return fail("bad_input", "runId");
    if (conversation !== undefined && typeof conversation !== "string")
      return fail("bad_input", "conversation");
    const id = runId.toLowerCase();
    const dir = dirFor(id);
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        log("warn", "harness.workspace_refused", {
          "run.id": id,
          outcome: "exists",
        });
        return fail("exists");
      }
      throw e;
    }
    let bytes = 0;
    if (conversation !== undefined) {
      const handle = await open(
        path.join(dir, CONVERSATION_FILE),
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        const data = Buffer.from(conversation, "utf8");
        bytes = data.byteLength;
        await handle.writeFile(data);
      } finally {
        await handle.close();
      }
      withConversation.add(id);
    }
    log("info", "harness.workspace_created", {
      "run.id": id,
      bytes,
      outcome: "ok",
    });
    return json(201, { directory: dir });
  }

  async function check(runId: string): Promise<Response> {
    const dir = dirFor(runId);
    const refuse = () => {
      log("warn", "harness.workspace_refused", {
        "run.id": runId,
        outcome: "unexpected_entry",
      });
      return fail("unexpected_entry");
    };
    let stat;
    try {
      stat = await lstat(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT")
        return fail("not_found");
      throw e;
    }
    if (!stat.isDirectory()) return refuse();
    const entries = await readdir(dir);
    const expected = withConversation.has(runId) ? [CONVERSATION_FILE] : [];
    if (
      entries.length !== expected.length ||
      !expected.every((name) => entries.includes(name))
    ) {
      return refuse();
    }
    for (const name of entries) {
      const entry = await lstat(path.join(dir, name));
      if (!entry.isFile() || entry.nlink !== 1) return refuse();
    }
    return json(200, { ok: true });
  }

  async function remove(runId: string): Promise<Response> {
    // fs.rm removes a link itself and never follows it.
    await rm(dirFor(runId), { recursive: true, force: true });
    withConversation.delete(runId);
    log("info", "harness.workspace_deleted", {
      "run.id": runId,
      outcome: "ok",
    });
    return json(204);
  }

  async function list(): Promise<Response> {
    const names = await readdir(sessionsDir);
    return json(200, { runIds: names.filter((n) => UUID.test(n)).sort() });
  }

  async function route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    if (url.pathname === "/healthz" && method === "GET") {
      return (await options.opencodeUp())
        ? json(200, { ok: true })
        : fail("unavailable");
    }
    if (!tokenMatches(request.headers.get("authorization"), token))
      return fail("unauthorized");

    if (url.pathname === "/v1/sessions") {
      if (method === "POST") return create(request);
      if (method === "GET") return list();
      return fail("not_found");
    }
    const m = /^\/v1\/sessions\/([^/]+)(\/check)?$/.exec(url.pathname);
    if (!m) return fail("not_found");
    const rawId = decodeURIComponent(m[1] ?? "");
    if (!UUID.test(rawId)) return fail("bad_input", "runId");
    const runId = rawId.toLowerCase();
    if (m[2] && method === "POST") return check(runId);
    if (!m[2] && method === "DELETE") return remove(runId);
    return fail("not_found");
  }

  async function handle(request: Request): Promise<Response> {
    try {
      return await route(request);
    } catch (e) {
      log("error", "harness.workspace_error", {
        "error.type": (e as NodeJS.ErrnoException).code ?? "internal",
      });
      return fail("internal");
    }
  }

  function listener(req: IncomingMessage, res: ServerResponse): void {
    const run = async () => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v))
          for (const item of v) headers.append(k, item);
      }
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const request = new Request(
        new URL(req.url ?? "/", "http://workspace.invalid"),
        {
          method: req.method ?? "GET",
          headers,
          ...(hasBody
            ? {
                body: req as unknown as ReadableStream<Uint8Array>,
                duplex: "half",
              }
            : {}),
        } as RequestInit,
      );
      const response = await handle(request);
      const out: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        out[key] = value;
      });
      res.writeHead(response.status, out);
      res.end(Buffer.from(await response.arrayBuffer()));
    };
    run().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  }

  return { handle, listener };
}
