// brokk-line end to end with the scripted LINE stand-in and in-memory
// inserts: no LINE, no database, no socket.

import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIRST_ACCOUNT,
  LINE_DECLARATION,
  mediaPath,
  mediaRefFor,
  type IntegrationEvent,
} from "@brokk/integration-api";
import { afterEach, describe, expect, it } from "vitest";
import { createLineApp, type LineApp } from "./app.js";
import {
  FRIEND_MID,
  GROUP_MID,
  OWN_MID,
  PNG,
  ScriptedConnector,
  TEST_TOKEN,
  UNDECRYPTABLE,
  receive,
  settle,
  sync,
  textMessage,
} from "./test-support.js";

interface Harness {
  dir: string;
  app: LineApp;
  connector: ScriptedConnector;
  events: IntegrationEvent[];
  heartbeats: number;
  exits: number[];
  db: { up: boolean };
  now: { t: number };
  request(
    path: string,
    init?: RequestInit & { token?: string | null },
  ): Promise<Response>;
}

const A = FIRST_ACCOUNT;
/** The first admin's own directories. */
const STATE = ["state", "accounts", A] as const;
const MEDIA = ["media", "accounts", A] as const;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function harness(
  options: {
    token?: boolean;
    recover?: "replay" | "history" | "off";
    mode?: "checkin" | "live";
    retryMs?: number;
  } = {},
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "brokk-line-"));
  const stateDir = join(dir, "state");
  await mkdir(join(dir, ...STATE), { recursive: true });
  if (options.token !== false) {
    await writeFile(join(dir, ...STATE, "authtoken"), "saved-token", {
      mode: 0o600,
    });
  }
  const connector = new ScriptedConnector();
  const h = {
    dir,
    connector,
    events: [] as IntegrationEvent[],
    heartbeats: 0,
    exits: [] as number[],
    db: { up: true },
    now: { t: Date.parse("2026-11-17T23:30:00Z") },
  } as Harness;
  h.app = createLineApp({
    settings: {
      apiToken: TEST_TOKEN,
      stateDir,
      mediaDir: join(dir, "media"),
      mediaMaxBytes: 1_000_000,
      recover: options.recover ?? "replay",
      ...(options.mode ? { mode: options.mode } : {}),
    },
    connectorFor: () => connector,
    insertEvent: async (e) => {
      if (!h.db.up) {
        throw Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
      }
      // Duplicate external ids are ignored, as insertEvent does.
      if (!h.events.some((x) => x.externalId === e.externalId))
        h.events.push(e);
    },
    insertHeartbeat: async (account) => {
      if (!h.db.up) throw new Error("down");
      expect(account).toBe(A);
      h.heartbeats++;
    },
    exit: (code) => h.exits.push(code),
    now: () => new Date(h.now.t),
    insertRetryMs: 2,
    drainMs: 100,
    mediaRetryDelayMs: 1,
    heartbeatIntervalMs: 3_600_000,
    stallCheckMs: 5,
    checkInRetryMs: options.retryMs ?? 3_600_000,
  });
  h.request = (path, init = {}) => {
    const headers = new Headers(init.headers);
    const token = init.token === undefined ? TEST_TOKEN : init.token;
    if (token) headers.set("authorization", `Bearer ${token}`);
    return h.app.server.handle(
      new Request(`http://brokk-line.test${path}`, { ...init, headers }),
    );
  };
  cleanups.push(async () => {
    await h.app.stop();
    await rm(dir, { recursive: true, force: true });
  });
  return h;
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function savedSync(h: Harness): Promise<string | undefined> {
  try {
    return JSON.parse(
      await readFile(join(h.dir, ...STATE, "sync.json"), "utf8"),
    ).talk.revision as string;
  } catch {
    return undefined;
  }
}

describe("start", () => {
  it("with no token: needs_login, no login attempt, no heartbeat", async () => {
    const h = await harness({ token: false });
    await h.app.start();
    expect(h.app.sessions.health).toBe("needs_login");
    expect(h.connector.tokenLogins).toEqual([]);
    expect(h.connector.qrLogins).toBe(0);
    h.app.liveness.noteExchange();
    const { Heartbeat } = await import("./heartbeat.js");
    const hb = new Heartbeat({
      liveness: h.app.liveness,
      insert: async () => {
        h.heartbeats++;
      },
    });
    expect(await hb.tick()).toBe("skipped");
    expect(h.heartbeats).toBe(0);
    const health = await (await h.request(`/v1/accounts/${A}/health`)).json();
    expect(health).toMatchObject({ state: "needs_login", blockedWrites: 0 });
    // The process itself serves.
    expect(await (await h.request("/v1/health")).json()).toMatchObject({
      state: "listening",
    });
  });

  it("with a saved token: logs in with it and listens", async () => {
    const h = await harness();
    await h.app.start();
    expect(h.connector.tokenLogins).toEqual(["saved-token"]);
    expect(h.app.sessions.health).toBe("listening");
  });

  it("a refused token gives needs_login and is not retried", async () => {
    const h = await harness();
    h.connector.tokenResult = "refused";
    await h.app.start();
    await settle();
    expect(h.app.sessions.health).toBe("needs_login");
    expect(h.connector.tokenLogins.length).toBe(1);
    expect(h.connector.qrLogins).toBe(0);
  });

  it("a network failure keeps it connecting and schedules a retry", async () => {
    const h = await harness();
    h.connector.tokenResult = "network";
    await h.app.start();
    expect(h.app.sessions.health).toBe("connecting");
    expect(h.connector.tokenLogins.length).toBe(1);
  });

  it("writes a rotated token at once", async () => {
    const h = await harness();
    await h.app.start();
    h.connector.lastHooks?.onAuthToken("rotated-token");
    await h.app.sessions.flushToken();
    const path = join(h.dir, ...STATE, "authtoken");
    expect(await readFile(path, "utf8")).toBe("rotated-token");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

describe("listener", () => {
  it("stores messages in order, and an edit and an unsend as separate events", async () => {
    const h = await harness();
    await h.app.start();
    const s = h.connector.session;
    s.contacts.set(FRIEND_MID, "Friend");
    s.push(
      receive(textMessage("1", { text: "first" }), 11),
      receive(
        textMessage("2", { from: OWN_MID, to: FRIEND_MID }),
        12,
        "SEND_MESSAGE",
      ),
      receive(
        textMessage("1", {
          text: "first, edited",
          contentMetadata: { UPDATED_TIME: "1763366500000" },
        }),
        13,
        "NOTIFIED_EDIT_MESSAGE",
      ),
      {
        revision: 14n,
        type: "NOTIFIED_DESTROY_MESSAGE",
        param1: FRIEND_MID,
        param2: "1",
      },
      { revision: 15n, type: "NOTIFIED_READ_MESSAGE" },
    );
    await until(() => h.events.length === 4, "4 events");
    expect(
      h.events.map((e) => [e.externalId, e.kind, e.editOf, e.fromOwner]),
    ).toEqual([
      ["1", "text", null, false],
      ["2", "text", null, true],
      ["1:edit:1763366500000", "text", "1", false],
      ["1:unsend", "unsend", "1", false],
    ]);
    expect(h.events[0]).toMatchObject({
      chatName: "Friend",
      senderName: "Friend",
    });
  });

  it("a message that cannot be decrypted becomes one unreadable event", async () => {
    const h = await harness();
    await h.app.start();
    h.connector.session.push(
      receive(
        textMessage("30", {
          to: GROUP_MID,
          toType: "GROUP",
          contentMetadata: { [UNDECRYPTABLE]: "1" },
        }),
        21,
      ),
      receive(textMessage("31"), 22),
    );
    await until(() => h.events.length === 2, "2 events");
    expect(h.events[0]).toMatchObject({
      externalId: "30:unreadable",
      kind: "unreadable",
      body: null,
      chatId: GROUP_MID,
    });
    expect(h.app.listener?.unreadable).toBe(1);
  });

  it("sets the sync position from sync.json before listening", async () => {
    const h = await harness();
    await writeFile(
      join(h.dir, ...STATE, "sync.json"),
      JSON.stringify({
        talk: { revision: "500", globalRev: "7", individualRev: "8" },
      }),
    );
    await h.app.start();
    expect(h.connector.session.getSyncData().talk).toEqual({
      revision: 500n,
      globalRev: 7n,
      individualRev: 8n,
    });
  });

  it("saves the sync position only after the events before it are stored", async () => {
    const h = await harness();
    await h.app.start();
    const s = h.connector.session;
    s.push(receive(textMessage("40"), 41));
    s.emitSync(sync(41));
    await until(() => h.events.length === 1, "event 40");
    await h.app.listener?.flushSync();
    expect(await savedSync(h)).toBe("41");

    h.db.up = false;
    s.push(receive(textMessage("41"), 42), receive(textMessage("42"), 43));
    s.emitSync(sync(43));
    await settle(50);
    await h.app.listener?.flushSync();
    expect(await savedSync(h)).toBe("41");
    expect(h.app.writer?.held).toBe(2);

    h.db.up = true;
    await until(() => h.events.length === 3, "held events stored");
    await h.app.listener?.flushSync();
    expect(await savedSync(h)).toBe("43");
  });

  it("a stream end exits with code 1 after saving the position of stored events only", async () => {
    const h = await harness();
    await h.app.start();
    const s = h.connector.session;
    s.push(receive(textMessage("50"), 51));
    s.emitSync(sync(51));
    await until(() => h.events.length === 1, "event 50");
    h.db.up = false;
    s.push(receive(textMessage("51"), 52));
    s.emitSync(sync(52));
    s.end();
    await until(() => h.exits.length === 1, "exit");
    expect(h.exits).toEqual([1]);
    expect(await savedSync(h)).toBe("51");
    expect(h.events.map((e) => e.externalId)).toEqual(["50"]);
  });

  it("a stream failure also exits with code 1: it never stays up receiving nothing", async () => {
    const h = await harness();
    await h.app.start();
    h.connector.session.fail();
    await until(() => h.exits.length === 1, "exit");
    expect(h.exits).toEqual([1]);
  });

  it("a stream that stays open but delivers nothing after pings exits with code 1", async () => {
    const h = await harness();
    await h.app.start();
    h.now.t += 30 * 60_000;
    await settle(20);
    expect(h.exits).toEqual([]); // no ping seen yet: quiet hours, not a stall
    h.connector.session.emitLog(
      "[LEGY/PUSH] [PUSH] receives ping frame. pingId:1",
    );
    h.now.t += 14 * 60_000;
    await new Promise((r) => setTimeout(r, 20));
    expect(h.exits).toEqual([]);
    h.now.t += 2 * 60_000;
    await until(() => h.exits.length === 1, "exit");
    expect(h.exits).toEqual([1]);
  });

  it("past 10,000 held events the process exits", async () => {
    const h = await harness();
    await h.app.start();
    h.db.up = false;
    for (let i = 0; i < 10_001; i++) {
      h.connector.session.push(receive(textMessage(`m${i}`), 1000 + i));
    }
    await until(() => h.exits.length > 0, "exit");
    expect(h.exits[0]).toBe(1);
  });

  it("history recovery inserts recent messages of chats that changed", async () => {
    const h = await harness({ recover: "history" });
    await writeFile(
      join(h.dir, ...STATE, "recover.json"),
      JSON.stringify({ [FRIEND_MID]: "60", [GROUP_MID]: "70" }),
    );
    const s = h.connector.session;
    s.boxes = [
      { chatId: FRIEND_MID, lastMessageId: "62", cursor: {} },
      { chatId: GROUP_MID, lastMessageId: "70", cursor: {} },
    ];
    s.history.set(FRIEND_MID, [textMessage("61"), textMessage("62")]);
    s.history.set(GROUP_MID, [
      textMessage("70", { to: GROUP_MID, toType: "GROUP" }),
    ]);
    await h.app.start();
    await until(() => h.events.length === 2, "recovered events");
    expect(h.events.map((e) => e.externalId)).toEqual(["61", "62"]);
    const path = join(h.dir, ...STATE, "recover.json");
    const read = async () =>
      JSON.parse(await readFile(path, "utf8")) as unknown;
    for (let i = 0; i < 100; i++) {
      if (JSON.stringify(await read()).includes('"62"')) break;
      await settle();
    }
    expect(await read()).toEqual({ [FRIEND_MID]: "62", [GROUP_MID]: "70" });
  });
});

describe("images", () => {
  it("stores the row with its media_ref first, then the file; fetch_image returns the same bytes", async () => {
    const h = await harness();
    await h.app.start();
    const s = h.connector.session;
    s.images.set("80", PNG);
    s.imageFailures.set("80", 2);
    s.push(receive(textMessage("80", { contentType: "IMAGE", text: "" }), 81));
    await until(() => h.events.length === 1, "image row");
    const ref = mediaRefFor("80", new Date(h.now.t));
    expect(h.events[0]).toMatchObject({ kind: "image", mediaRef: ref });
    const file = mediaPath(join(h.dir, ...MEDIA), ref);
    await until(() => existsSync(file), "image file");

    const res = await h.request(`/v1/accounts/${A}/reads/fetch_image`, {
      method: "POST",
      body: JSON.stringify({ input: { mediaRef: ref } }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  });

  it("a download that keeps failing leaves the row, and fetch answers media_missing", async () => {
    const h = await harness();
    await h.app.start();
    h.connector.session.imageFailures.set("90", 99);
    h.connector.session.push(
      receive(textMessage("90", { contentType: "IMAGE", text: "" }), 91),
    );
    await until(() => h.events.length === 1, "image row");
    await settle(50);
    const res = await h.request(`/v1/accounts/${A}/reads/fetch_image`, {
      method: "POST",
      body: JSON.stringify({ input: { mediaRef: h.events[0]?.mediaRef } }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "media_missing" });
  });
});

describe("heartbeat", () => {
  it("is written only while listening with a ping or operation in the last 60 seconds", async () => {
    const h = await harness();
    const { Heartbeat } = await import("./heartbeat.js");
    await h.app.start();
    const hb = new Heartbeat({
      liveness: h.app.liveness,
      insert: async () => {
        h.heartbeats++;
      },
    });
    expect(await hb.tick()).toBe("skipped");
    h.connector.session.emitLog(
      "[LEGY/PUSH] [PUSH] receives ping frame. pingId:3",
    );
    expect(await hb.tick()).toBe("written");
    h.now.t += 61_000;
    expect(await hb.tick()).toBe("skipped");
    h.connector.session.push({ revision: 100n, type: "NOTIFIED_TYPING" });
    await settle();
    expect(await hb.tick()).toBe("written");
    expect(h.heartbeats).toBe(2);
  });
});

describe("routes", () => {
  it("answers 401 without the token or with a wrong one, and /healthz without it", async () => {
    const h = await harness();
    for (const [method, path] of [
      ["GET", "/v1/capabilities"],
      ["GET", "/v1/health"],
      ["POST", `/v1/accounts/${A}/reads/fetch_image`],
      ["POST", "/v1/purge"],
      ["POST", `/v1/accounts/${A}/login`],
      ["GET", `/v1/accounts/${A}/login`],
      ["POST", `/v1/accounts/${A}/login/cancel`],
    ] as const) {
      for (const token of [null, "cd".repeat(32)]) {
        const res = await h.request(path, { method, token });
        expect(res.status, `${method} ${path}`).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      }
    }
    const ok = await h.request("/healthz", { token: null });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
  });

  it("serves LINE's declaration", async () => {
    const h = await harness();
    expect(await (await h.request("/v1/capabilities")).json()).toEqual(
      JSON.parse(JSON.stringify(LINE_DECLARATION)),
    );
  });

  it("fetch_image with a mediaRef that does not match answers 400", async () => {
    const h = await harness();
    const res = await h.request(`/v1/accounts/${A}/reads/fetch_image`, {
      method: "POST",
      body: JSON.stringify({ input: { mediaRef: "../../state/authtoken" } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_input", field: "mediaRef" });
  });

  it("purge deletes days before the date, keeps that day, and a purged image answers media_missing", async () => {
    const h = await harness();
    const media = join(h.dir, ...MEDIA);
    const old = mediaRefFor("a", new Date("2026-11-15T10:00:00Z"));
    const kept = mediaRefFor("b", new Date("2026-11-16T10:00:00Z"));
    const { writeMediaFile } = await import("@brokk/integration-api");
    await writeMediaFile(media, old, PNG);
    await writeMediaFile(media, kept, PNG);
    const res = await h.request("/v1/purge", {
      method: "POST",
      body: JSON.stringify({ before: "2026-11-16" }),
    });
    expect(await res.json()).toEqual({ deletedFiles: 1, deletedDays: 1 });
    const again = await h.request("/v1/purge", {
      method: "POST",
      body: JSON.stringify({ before: "2026-11-16" }),
    });
    expect(await again.json()).toEqual({ deletedFiles: 0, deletedDays: 0 });
    const gone = await h.request(`/v1/accounts/${A}/reads/fetch_image`, {
      method: "POST",
      body: JSON.stringify({ input: { mediaRef: old } }),
    });
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "media_missing" });
    expect(existsSync(mediaPath(media, kept))).toBe(true);
  });
});

describe("QR login", () => {
  it("goes qr, pin, logged_in, saves the token and starts listening", async () => {
    const h = await harness({ token: false });
    await h.app.start();
    const started = await h.request(`/v1/accounts/${A}/login`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(started.status).toBe(202);
    expect(await started.json()).toMatchObject({ state: "starting" });
    expect(h.app.sessions.health).toBe("logging_in");

    const busy = await h.request(`/v1/accounts/${A}/login`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: "login_in_progress" });

    h.connector.showQr("line://login/example");
    expect(
      await (await h.request(`/v1/accounts/${A}/login`)).json(),
    ).toMatchObject({
      state: "qr",
      qrUrl: "line://login/example",
    });
    h.connector.showPin("654321");
    expect(
      await (await h.request(`/v1/accounts/${A}/login`)).json(),
    ).toMatchObject({
      state: "pin",
      pin: "654321",
    });
    h.connector.confirm("new-token");
    await until(() => h.app.sessions.health === "listening", "listening");
    expect(
      await (await h.request(`/v1/accounts/${A}/login`)).json(),
    ).toMatchObject({
      state: "logged_in",
    });
    expect(await readFile(join(h.dir, ...STATE, "authtoken"), "utf8")).toBe(
      "new-token",
    );

    const again = await h.request(`/v1/accounts/${A}/login`, {
      method: "POST",
      body: JSON.stringify({ replace: false }),
    });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "already_logged_in" });
  });

  it("cancel ends a running login with cancelled", async () => {
    const h = await harness({ token: false });
    await h.app.start();
    await h.request(`/v1/accounts/${A}/login`, { method: "POST", body: "{}" });
    h.connector.showQr("line://login/example");
    const res = await h.request(`/v1/accounts/${A}/login/cancel`, {
      method: "POST",
    });
    expect(await res.json()).toMatchObject({
      state: "failed",
      error: "cancelled",
    });
    expect(h.app.sessions.health).toBe("needs_login");
  });

  it("an expired QR code fails with qr_expired", async () => {
    const h = await harness({ token: false });
    await h.app.start();
    await h.request(`/v1/accounts/${A}/login`, { method: "POST", body: "{}" });
    h.connector.failQr("qr_expired");
    await until(() => h.app.sessions.getLogin().state === "failed", "failed");
    expect(h.app.sessions.getLogin()).toMatchObject({ error: "qr_expired" });
    expect(h.app.sessions.health).toBe("needs_login");
  });

  it("replace stops the session and deletes the old token and storage first", async () => {
    const h = await harness();
    await writeFile(join(h.dir, ...STATE, "linejs-storage.json"), "{}");
    await h.app.start();
    expect(h.app.sessions.health).toBe("listening");
    const res = await h.request(`/v1/accounts/${A}/login`, {
      method: "POST",
      body: JSON.stringify({ replace: true }),
    });
    expect(res.status).toBe(202);
    expect(h.connector.session.closed).toBe(true);
    expect(existsSync(join(h.dir, ...STATE, "authtoken"))).toBe(false);
    expect(existsSync(join(h.dir, ...STATE, "linejs-storage.json"))).toBe(
      false,
    );
    expect(h.exits).toEqual([]);
  });
});

describe("check-in mode", () => {
  const checkIn = (h: Harness) =>
    h.request(`/v1/accounts/${A}/reads/check_in`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: {} }),
    });
  const tick = async (h: Harness) => {
    const { Heartbeat } = await import("./heartbeat.js");
    return new Heartbeat({
      liveness: h.app.liveness,
      insert: async () => {
        h.heartbeats++;
      },
    }).tick();
  };

  it("stays logged in without listening, and stores what arrived only when asked", async () => {
    const h = await harness({ mode: "checkin" });
    await h.app.start();
    expect(h.app.sessions.health).toBe("listening");
    const session = h.connector.session;
    session.push(
      receive(textMessage("m1"), 11),
      receive(textMessage("m2"), 12),
    );
    await settle();
    // Nothing is read until brokk-core asks.
    expect(h.events).toEqual([]);
    expect(session.syncCalls).toBe(0);

    const res = await checkIn(h);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      result: { stored: 2, mode: "checkin" },
    });
    expect(h.events.map((e) => e.externalId)).toEqual(["m1", "m2"]);
    // Logged in and the check-in worked: the heartbeat says so.
    expect(await tick(h)).toBe("written");
  });

  it("sends an approved message between check-ins, over the kept login", async () => {
    const h = await harness({ mode: "checkin" });
    await h.app.start();
    const send = () =>
      h.request(`/v1/accounts/${A}/actions/send_message`, {
        method: "POST",
        body: JSON.stringify({
          proposalId: "00000000-0000-4000-8000-00000000000a",
          fields: { chatId: GROUP_MID, text: "hi" },
        }),
      });
    const first = await send();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      outcome: "done",
      item: { messageId: "sent-1" },
    });
    expect(await (await send()).json()).toMatchObject({
      outcome: "already_applied",
    });
    const session = h.connector.session;
    expect(session.sent).toEqual([{ chatId: GROUP_MID, text: "hi" }]);
    expect(session.syncCalls).toBe(0);

    const tag = (mentions: string) =>
      h.request(`/v1/accounts/${A}/actions/send_message`, {
        method: "POST",
        body: JSON.stringify({
          proposalId: "00000000-0000-4000-8000-00000000000b",
          fields: { chatId: GROUP_MID, text: "@Friend hi", mentions },
        }),
      });
    const mention = { start: 0, end: 7, userId: FRIEND_MID };
    for (const wrong of ["{", JSON.stringify([{ ...mention, end: 99 }])])
      expect((await tag(wrong)).status).toBe(400);
    expect(session.sent).toHaveLength(1);
    expect((await tag(JSON.stringify([mention]))).status).toBe(200);
    expect(session.sent[1]).toMatchObject({ mentions: [mention] });
  });

  it("answers upstream_unavailable when LINE fails, and heartbeats stop until a check-in works", async () => {
    const h = await harness({ mode: "checkin" });
    await h.app.start();
    const session = h.connector.session;
    session.syncAnswers.push(new Error("network"));
    const failed = await checkIn(h);
    expect(failed.status).toBe(503);
    expect(await tick(h)).toBe("skipped");
    expect((await checkIn(h)).status).toBe(200);
    expect(await tick(h)).toBe("written");
  });

  it("tries a failed check-in again by itself", async () => {
    const h = await harness({ mode: "checkin", retryMs: 5 });
    await h.app.start();
    const session = h.connector.session;
    session.syncAnswers.push(new Error("network"));
    expect((await checkIn(h)).status).toBe(503);
    await until(() => session.syncCalls >= 2, "the retry");
    await until(() => h.app.liveness.receiving(), "heartbeats back");
  });

  it("a new login after a failed check-in is connected at once", async () => {
    const h = await harness({ mode: "checkin" });
    await h.app.start();
    h.connector.session.syncAnswers.push(new Error("signed out"));
    expect((await checkIn(h)).status).toBe(503);
    expect(await tick(h)).toBe("skipped");

    await h.request(`/v1/accounts/${A}/login`, {
      method: "POST",
      body: JSON.stringify({ replace: true }),
    });
    h.heartbeats = 0;
    h.connector.showQr("line://login/example");
    h.connector.confirm("new-token");
    await until(() => h.app.sessions.health === "listening", "listening");
    // The old session's failure says nothing about the new one, and the
    // first heartbeat does not wait for the interval.
    await until(() => h.heartbeats === 1, "the first heartbeat");
    expect(h.app.liveness.receiving()).toBe(true);
  });

  it("reads changed chats from history when LINE answers with a full sync", async () => {
    const h = await harness({ mode: "checkin" });
    await h.app.start();
    const session = h.connector.session;
    session.boxes = [{ chatId: GROUP_MID, lastMessageId: "g1", cursor: {} }];
    // A first check-in saves each chat's last message.
    expect((await checkIn(h)).status).toBe(200);
    session.boxes = [{ chatId: GROUP_MID, lastMessageId: "g2", cursor: {} }];
    session.history.set(GROUP_MID, [textMessage("g2", { to: GROUP_MID })]);
    session.syncAnswers.push({
      operations: [],
      caughtUp: false,
      fullSync: true,
    });
    const res = await checkIn(h);
    expect(await res.json()).toEqual({
      result: { stored: 1, mode: "checkin" },
    });
    expect(h.events.map((e) => e.externalId)).toContain("g2");
  });

  it("answers at once when always connected", async () => {
    const h = await harness({ mode: "live" });
    await h.app.start();
    expect(await (await checkIn(h)).json()).toEqual({
      result: { stored: 0, mode: "live" },
    });
    expect(h.connector.session.syncCalls).toBe(0);
  });
});

describe("accounts (Phase 11)", () => {
  const B = "0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b";

  async function twoAccounts() {
    const dir = await mkdtemp(join(tmpdir(), "brokk-line-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    for (const id of [A, B]) {
      await mkdir(join(dir, "state", "accounts", id), { recursive: true });
      await writeFile(
        join(dir, "state", "accounts", id, "authtoken"),
        `t-${id}`,
      );
    }
    const connectors = new Map<string, ScriptedConnector>();
    const events: IntegrationEvent[] = [];
    const beats: string[] = [];
    const app = createLineApp({
      settings: {
        apiToken: TEST_TOKEN,
        stateDir: join(dir, "state"),
        mediaDir: join(dir, "media"),
        mediaMaxBytes: 1_000_000,
        recover: "off",
        mode: "checkin",
      },
      connectorFor: (id) => {
        const c = new ScriptedConnector();
        connectors.set(id, c);
        return c;
      },
      insertEvent: async (e) => {
        events.push(e);
      },
      insertHeartbeat: async (account) => {
        beats.push(account);
      },
      exit: () => {},
      heartbeatIntervalMs: 5,
      checkInRetryMs: 3_600_000,
    });
    cleanups.push(() => app.stop());
    const request = (path: string, init: RequestInit = {}) =>
      app.server.handle(
        new Request(`http://brokk-line.test${path}`, {
          ...init,
          headers: {
            authorization: `Bearer ${TEST_TOKEN}`,
            ...(init.body ? { "content-type": "application/json" } : {}),
          },
        }),
      );
    await app.start();
    return { dir, app, connectors, events, beats, request };
  }

  it("logs each account in with its own token and keeps its events, heartbeats and images to itself", async () => {
    const t = await twoAccounts();
    expect(t.connectors.get(A)?.tokenLogins).toEqual([`t-${A}`]);
    expect(t.connectors.get(B)?.tokenLogins).toEqual([`t-${B}`]);
    expect(t.app.account(B).sessions.health).toBe("listening");

    t.connectors.get(A)?.session.push(receive(textMessage("a1"), 1));
    t.connectors.get(B)?.session.push(receive(textMessage("b1"), 1));
    await settle();
    // Check-ins from both at once run one after the other.
    let active = 0;
    let most = 0;
    for (const c of t.connectors.values()) {
      const s = c.session;
      const sync = s.syncOnce.bind(s);
      s.syncOnce = async () => {
        active++;
        most = Math.max(most, active);
        await new Promise((r) => setTimeout(r, 5));
        try {
          return await sync();
        } finally {
          active--;
        }
      };
    }
    const [ra, rb] = await Promise.all([
      t.request(`/v1/accounts/${A}/reads/check_in`, {
        method: "POST",
        body: JSON.stringify({ input: {} }),
      }),
      t.request(`/v1/accounts/${B}/reads/check_in`, {
        method: "POST",
        body: JSON.stringify({ input: {} }),
      }),
    ]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect(most).toBe(1);
    expect(t.events.map((e) => [e.externalId, e.account]).sort()).toEqual([
      ["a1", A],
      ["b1", B],
    ]);
    // Each account's heartbeats carry its own account.
    await until(() => new Set(t.beats).size === 2, "both heartbeats");
    expect(new Set(t.beats)).toEqual(new Set([A, B]));

    // A mediaRef resolves only inside its own account's directory.
    const ref = mediaRefFor("img-1", new Date("2026-11-18T00:00:00Z"));
    const { writeMediaFile } = await import("@brokk/integration-api");
    await writeMediaFile(join(t.dir, "media", "accounts", A), ref, PNG);
    const fetch = (id: string) =>
      t.request(`/v1/accounts/${id}/reads/fetch_image`, {
        method: "POST",
        body: JSON.stringify({ input: { mediaRef: ref } }),
      });
    expect((await fetch(A)).status).toBe(200);
    expect((await fetch(B)).status).not.toBe(200);
  });

  it("a new account's first QR login has its state directory ready, as LINEJS needs", async () => {
    const t = await twoAccounts();
    const C = "0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c";
    const dir = join(t.dir, "state", "accounts", C);
    expect(existsSync(dir)).toBe(false);
    const started = await t.request(`/v1/accounts/${C}/login`, {
      method: "POST",
      body: "{}",
    });
    expect(started.status).toBe(202);
    // LINEJS opens its FileStorage in that directory as the QR login starts.
    expect(existsSync(dir)).toBe(true);
    expect(t.connectors.get(C)?.qrLogins).toBe(1);
  });

  it("forgets an account: signs it out and removes its files, leaving the others", async () => {
    const t = await twoAccounts();
    const res = await t.request(`/v1/accounts/${B}`, { method: "DELETE" });
    expect(await res.json()).toEqual({ forgotten: true });
    expect(existsSync(join(t.dir, "state", "accounts", B))).toBe(false);
    expect(
      await (await t.request(`/v1/accounts/${B}/health`)).json(),
    ).toMatchObject({ state: "needs_login" });
    expect(t.app.accounts()).toEqual([A]);
    expect(t.app.account(A).sessions.health).toBe("listening");
  });

  it("moves a single-account state and media to the first admin's account at start", async () => {
    const dir = await mkdtemp(join(tmpdir(), "brokk-line-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, "state"), { recursive: true });
    await writeFile(join(dir, "state", "authtoken"), "legacy-token");
    await writeFile(join(dir, "state", "sync.json"), "{}");
    const ref = mediaRefFor("old", new Date("2026-11-01T00:00:00Z"));
    const { writeMediaFile } = await import("@brokk/integration-api");
    await writeMediaFile(join(dir, "media"), ref, PNG);
    const connector = new ScriptedConnector();
    const app = createLineApp({
      settings: {
        apiToken: TEST_TOKEN,
        stateDir: join(dir, "state"),
        mediaDir: join(dir, "media"),
        mediaMaxBytes: 1_000_000,
        recover: "off",
        mode: "checkin",
      },
      connectorFor: () => connector,
      insertEvent: async () => {},
      insertHeartbeat: async () => {},
      exit: () => {},
    });
    cleanups.push(() => app.stop());
    await app.start();
    expect(connector.tokenLogins).toEqual(["legacy-token"]);
    expect(existsSync(join(dir, "state", "authtoken"))).toBe(false);
    expect(existsSync(join(dir, ...STATE, "sync.json"))).toBe(true);
    expect(existsSync(mediaPath(join(dir, ...MEDIA), ref))).toBe(true);
    expect(existsSync(join(dir, "media", "2026"))).toBe(false);
  });
});
