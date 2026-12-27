// The workspace endpoint, through its fetch-style handler (no port needed).
import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  readdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkspace, type Workspace } from "../src/workspace.js";
import { memoryLog, removeDir, tempDir, TOKEN } from "./helpers.js";

const BASE = "http://harness.example.test:8090";
let root: string;
let sessions: string;
let ws: Workspace;
let up = true;
let log: ReturnType<typeof memoryLog>;

beforeEach(async () => {
  root = await tempDir("ws");
  sessions = path.join(root, "s");
  await mkdir(sessions, { mode: 0o700 });
  await writeFile(path.join(root, "outside.txt"), "OUTSIDE-SECRET");
  up = true;
  log = memoryLog();
  ws = createWorkspace({
    sessionsDir: sessions,
    token: TOKEN,
    opencodeUp: async () => up,
    log,
  });
});
afterEach(async () => {
  await removeDir(root);
});

function call(
  method: string,
  p: string,
  body?: unknown,
  token: string | null = TOKEN,
): Promise<Response> {
  return ws.handle(
    new Request(`${BASE}${p}`, {
      method,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
  );
}

async function expectError(
  r: Response,
  status: number,
  error: string,
  field?: string,
) {
  expect(r.status).toBe(status);
  expect(await r.json()).toEqual(field ? { error, field } : { error });
}

describe("workspace endpoint", () => {
  it("answers /healthz without a token, 503 when OpenCode is down", async () => {
    expect((await call("GET", "/healthz", undefined, null)).status).toBe(200);
    up = false;
    await expectError(
      await call("GET", "/healthz", undefined, null),
      503,
      "unavailable",
    );
  });

  it("refuses every other path without the right token, before routing", async () => {
    for (const token of [null, "", "x", TOKEN.slice(1), `${TOKEN}0`]) {
      await expectError(
        await call("GET", "/v1/sessions", undefined, token),
        401,
        "unauthorized",
      );
      await expectError(
        await call("GET", "/v1/nothing", undefined, token),
        401,
        "unauthorized",
      );
    }
  });

  it("creates a directory with the conversation file, checks it, lists it and deletes it", async () => {
    const runId = randomUUID();
    const conversation = "# Conversation\n\nowner: สวัสดี\n";
    const created = await call("POST", "/v1/sessions", { runId, conversation });
    expect(created.status).toBe(201);
    const dir = path.join(sessions, runId);
    expect(await created.json()).toEqual({ directory: dir });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    const file = path.join(dir, "conversation.md");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).toBe(conversation);

    const checked = await call("POST", `/v1/sessions/${runId}/check`);
    expect(checked.status).toBe(200);
    expect(await checked.json()).toEqual({ ok: true });

    expect(await (await call("GET", "/v1/sessions")).json()).toEqual({
      runIds: [runId],
    });

    expect((await call("DELETE", `/v1/sessions/${runId}`)).status).toBe(204);
    expect(await readdir(sessions)).toEqual([]);
    expect(await (await call("GET", "/v1/sessions")).json()).toEqual({
      runIds: [],
    });
    // Deleting again is still 204.
    expect((await call("DELETE", `/v1/sessions/${runId}`)).status).toBe(204);

    // The conversation text is never logged.
    expect(JSON.stringify(log.lines)).not.toContain("สวัสดี");
    expect(log.lines).toContainEqual({
      level: "info",
      event: "harness.workspace_created",
      "run.id": runId,
      bytes: Buffer.byteLength(conversation),
      outcome: "ok",
    });
  });

  it("an empty directory (timer, trigger, handed-task and checkpoint runs) passes when empty", async () => {
    const runId = randomUUID();
    expect((await call("POST", "/v1/sessions", { runId })).status).toBe(201);
    expect((await call("POST", `/v1/sessions/${runId}/check`)).status).toBe(
      200,
    );
    await writeFile(path.join(sessions, runId, "conversation.md"), "planted");
    await expectError(
      await call("POST", `/v1/sessions/${runId}/check`),
      409,
      "unexpected_entry",
    );
  });

  it("refuses a directory holding a symbolic link", async () => {
    const runId = randomUUID();
    await call("POST", "/v1/sessions", { runId, conversation: "x" });
    await symlink(
      path.join(root, "outside.txt"),
      path.join(sessions, runId, "link.txt"),
    );
    await expectError(
      await call("POST", `/v1/sessions/${runId}/check`),
      409,
      "unexpected_entry",
    );
    expect(
      log.lines.some((l) => l["event"] === "harness.workspace_refused"),
    ).toBe(true);
  });

  it("refuses a conversation file replaced by a link", async () => {
    const runId = randomUUID();
    await call("POST", "/v1/sessions", { runId, conversation: "x" });
    const file = path.join(sessions, runId, "conversation.md");
    await removeDir(file);
    await symlink(path.join(root, "outside.txt"), file);
    await expectError(
      await call("POST", `/v1/sessions/${runId}/check`),
      409,
      "unexpected_entry",
    );
  });

  it("refuses a conversation file with a second hard link", async () => {
    const runId = randomUUID();
    await call("POST", "/v1/sessions", { runId, conversation: "x" });
    await link(
      path.join(sessions, runId, "conversation.md"),
      path.join(root, "hard.md"),
    );
    await expectError(
      await call("POST", `/v1/sessions/${runId}/check`),
      409,
      "unexpected_entry",
    );
  });

  it("refuses a directory holding a second file or a subdirectory", async () => {
    const a = randomUUID();
    await call("POST", "/v1/sessions", { runId: a, conversation: "x" });
    await writeFile(path.join(sessions, a, "second.md"), "y");
    await expectError(
      await call("POST", `/v1/sessions/${a}/check`),
      409,
      "unexpected_entry",
    );

    const b = randomUUID();
    await call("POST", "/v1/sessions", { runId: b, conversation: "x" });
    await mkdir(path.join(sessions, b, "notes"));
    await expectError(
      await call("POST", `/v1/sessions/${b}/check`),
      409,
      "unexpected_entry",
    );
  });

  it("refuses a session directory that is itself a link, and deletes only the link", async () => {
    const runId = randomUUID();
    await mkdir(path.join(root, "elsewhere"));
    await writeFile(path.join(root, "elsewhere", "keep.txt"), "keep");
    await symlink(path.join(root, "elsewhere"), path.join(sessions, runId));
    await expectError(
      await call("POST", `/v1/sessions/${runId}/check`),
      409,
      "unexpected_entry",
    );
    expect((await call("DELETE", `/v1/sessions/${runId}`)).status).toBe(204);
    expect(
      await readFile(path.join(root, "elsewhere", "keep.txt"), "utf8"),
    ).toBe("keep");
  });

  it("deletes a directory with links in it without following them", async () => {
    const runId = randomUUID();
    await call("POST", "/v1/sessions", { runId, conversation: "x" });
    await symlink(root, path.join(sessions, runId, "up"));
    expect((await call("DELETE", `/v1/sessions/${runId}`)).status).toBe(204);
    expect(await readFile(path.join(root, "outside.txt"), "utf8")).toBe(
      "OUTSIDE-SECRET",
    );
    expect(await readdir(sessions)).toEqual([]);
  });

  it("answers 409 exists for a second create of the same run", async () => {
    const runId = randomUUID();
    expect((await call("POST", "/v1/sessions", { runId })).status).toBe(201);
    await expectError(
      await call("POST", "/v1/sessions", { runId, conversation: "x" }),
      409,
      "exists",
    );
  });

  it("checks its input", async () => {
    await expectError(
      await call("POST", "/v1/sessions", { runId: "../x" }),
      400,
      "bad_input",
      "runId",
    );
    await expectError(
      await call("POST", "/v1/sessions", {
        runId: randomUUID(),
        conversation: 5,
      }),
      400,
      "bad_input",
      "conversation",
    );
    await expectError(
      await call("POST", "/v1/sessions", { runId: randomUUID(), extra: 1 }),
      400,
      "bad_input",
      "extra",
    );
    await expectError(
      await call("POST", "/v1/sessions", "not json"),
      400,
      "bad_input",
      "body",
    );
    await expectError(
      await call("POST", "/v1/sessions/..%2Fx/check"),
      400,
      "bad_input",
      "runId",
    );
    await expectError(
      await call("DELETE", "/v1/sessions/not-a-uuid"),
      400,
      "bad_input",
      "runId",
    );
    await expectError(
      await call("POST", `/v1/sessions/${randomUUID()}/check`),
      404,
      "not_found",
    );
    await expectError(await call("PUT", "/v1/sessions"), 404, "not_found");
    expect(await readdir(sessions)).toEqual([]);
  });

  it("answers 413 for a conversation over 8 MiB", async () => {
    const runId = randomUUID();
    await expectError(
      await call("POST", "/v1/sessions", {
        runId,
        conversation: "a".repeat(8 * 1024 * 1024 + 1),
      }),
      413,
      "too_large",
    );
    expect(await readdir(sessions)).toEqual([]);
  });

  it("marks every answer no-store", async () => {
    const r = await call("GET", "/v1/sessions");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });
});
