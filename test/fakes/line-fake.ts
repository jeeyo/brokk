// A stand-in for brokk-line. It serves the same integration routes with the
// same token check (built with @brokk/integration-api's server), and inserts
// events and heartbeats into the database the way brokk-line does, connected
// as the restricted `brokk_event_source` account, which may only INSERT.
//
// Interface routes (token needed): /v1/capabilities, /v1/health, /v1/purge,
// and per account (Phase 11) /v1/accounts/{account}/health,
// /reads/fetch_image, /reads/check_in, /login, /login/cancel.
//
// Control routes (no token, fake only, POST with JSON). Each takes an
// optional "account" (a user id; default the first admin's), since every
// account signs in and has heartbeats on its own:
//   /fake/login/scan     qr -> pin (PIN 123456)
//   /fake/login/confirm  pin -> logged_in; heartbeats on
//   /fake/heartbeats     {"on": boolean}
//   /fake/clock          {"advanceMs": n} or {"set": iso}; one heartbeat per
//                        whole minute of test clock while heartbeats are on
//   /fake/events         a script (below); plays it
//   /fake/state          {"state": "listening" | ...}; the health state
//   /fake/sent           the messages sent with the send_message action
//   /fake/sends          {"fail": code or null}; what the next sends answer
//                        {"plainOnly": true}: chats take no encrypted messages
//   /fake/reset          back to the start for every account: needs_login,
//                        heartbeats off
//
// Script (JSON); "account" is optional on each event and heartbeat:
//   {
//     "events": [
//       { "externalId": "m1", "chatId": "c1", "chatKind": "group",
//         "chatName": "Family", "senderId": "u1", "senderName": "A",
//         "kind": "text", "body": "hello", "sentAt": "2026-11-17T08:00:00+07:00",
//         "fromOwner": false, "mentionsOwner": false, "editOf": null }
//     ],
//     "heartbeats": [ { "at": "2026-11-17T08:00:00+07:00" }, {} ]
//   }
//
// Run directly (after `pnpm build`):
//   LINE_FAKE_TOKEN=<64 hex> LINE_FAKE_PORT=8091 LINE_FAKE_MEDIA_DIR=... \
//   BROKK_DATABASE_URL=postgres://... BROKK_DB_EVENT_SOURCE_PASSWORD=... \
//   [LINE_FAKE_SCRIPT=script.json] node test/fakes/line-fake.ts

import { mkdtemp, readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  EVENT_SOURCE_ROLE,
  insertEvent,
  insertHeartbeat,
  roleUrl,
  type ChatKind,
  type DbClient,
  type EventKind,
  type NewEvent,
} from "@brokk/db";
import {
  createIntegrationServer,
  CHECK_IN,
  FIRST_ACCOUNT,
  isAccount,
  isErrorCode,
  FETCH_IMAGE,
  HEALTH_STATES,
  IntegrationError,
  LINE_DECLARATION,
  LINE_INTEGRATION,
  SEND_MESSAGE,
  mediaRefFor,
  purgeMediaBefore,
  readMediaFile,
  toNodeListener,
  writeMediaFile,
  type ErrorCode,
  type HealthState,
  type LoginStatus,
} from "@brokk/integration-api";

export const INTEGRATION = LINE_INTEGRATION;
export const FAKE_QR_URL = "line-fake://login/1";
export const FAKE_PIN = "123456";

/** A 1x1 PNG, written for every scripted image event. */
export const FAKE_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const MINUTE = 60_000;

export interface ScriptedEvent {
  externalId: string;
  chatId: string;
  chatKind: ChatKind;
  chatName?: string | null;
  senderId: string;
  senderName?: string | null;
  kind: EventKind;
  /** Kept for text and location events and for edits; null for every other kind. */
  body?: string | null;
  /** Ignored for images: computed with mediaRefFor, as brokk-line does. */
  mediaRef?: string | null;
  /** ISO 8601 time. */
  sentAt: string;
  fromOwner?: boolean;
  mentionsOwner?: boolean;
  /** For an edit or an unsend marker, the original message id. */
  editOf?: string | null;
  /** Whose sign-in it came from (Phase 11). Default the first admin's. */
  account?: string;
}

export interface ScriptedHeartbeat {
  /** ISO 8601 time. Omit to let the database use now(). */
  at?: string;
  /** Default the first admin's. */
  account?: string;
}

export interface LineScript {
  events?: ScriptedEvent[];
  heartbeats?: ScriptedHeartbeat[];
}

/** The event row for a scripted event. `arrivedAt` names an image's day directory. */
export function toNewEvent(
  e: ScriptedEvent,
  arrivedAt: Date = new Date(),
): NewEvent {
  const keepsBody =
    e.kind === "text" || e.kind === "location" || Boolean(e.editOf);
  return {
    integration: INTEGRATION,
    account: e.account ?? FIRST_ACCOUNT,
    externalId: e.externalId,
    chatId: e.chatId,
    chatKind: e.chatKind,
    chatName: e.chatName ?? null,
    senderId: e.senderId,
    senderName: e.senderName ?? null,
    fromOwner: e.fromOwner ?? false,
    mentionsOwner: e.mentionsOwner ?? false,
    editOf: e.editOf ?? null,
    kind: e.kind,
    body: keepsBody && e.kind !== "unsend" ? (e.body ?? null) : null,
    mediaRef:
      e.kind === "image" && !e.editOf
        ? mediaRefFor(e.externalId, arrivedAt)
        : null,
    sentAt: new Date(e.sentAt),
  };
}

export async function loadScript(path: string): Promise<LineScript> {
  return JSON.parse(await readFile(path, "utf8")) as LineScript;
}

/** Opens a one-connection pool as the event-source account. */
export function connectAsEventSource(
  ownerUrl: string,
  password: string,
): DbClient {
  return createDb(roleUrl(ownerUrl, EVENT_SOURCE_ROLE, password), {
    max: 1,
    applicationName: "line-fake",
  });
}

export interface LineFakeOptions {
  /** Hex, at least 64 characters: the token brokk-core sends. */
  token: string;
  /** Where images are written and served from. */
  mediaDir: string;
  /** Event-source connection. Without it, events and heartbeats answer 503. */
  db?: DbClient;
  /** Start of the test clock. Default: real time. */
  now?: () => Date;
  /** Real-time heartbeat timer while heartbeats are on. Default 60 000; 0 for none. */
  heartbeatIntervalMs?: number;
}

export interface LineFake {
  handle(request: Request): Promise<Response>;
  listener(req: IncomingMessage, res: ServerResponse): void;
  /** The fake's test clock. */
  now(): Date;
  /** Moves the clock; writes one heartbeat per whole minute passed while heartbeats are on. */
  advance(ms: number): Promise<void>;
  /** Plays a script: events in order, then heartbeats. Returns the media refs written. */
  play(script: LineScript): Promise<string[]>;
  /** For one account (default the first admin's). */
  setHeartbeats(on: boolean, account?: string): Promise<void>;
  /** Stops the heartbeat timer. */
  close(): void;
}

class NoDatabase extends Error {}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
    },
  });
}

export function createLineFake(options: LineFakeOptions): LineFake {
  const startedAt = new Date().toISOString();
  const realNow = options.now ?? (() => new Date());
  let offsetMs = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const intervalMs = options.heartbeatIntervalMs ?? MINUTE;

  const now = () => new Date(realNow().getTime() + offsetMs);

  /** One account's sign-in, as one brokk-line session. */
  interface AccountState {
    health: HealthState;
    login: LoginStatus;
    heartbeatsOn: boolean;
    lastExchangeAt: string | null;
  }
  const accounts = new Map<string, AccountState>();
  function stateOf(account: string): AccountState {
    let a = accounts.get(account);
    if (!a) {
      // Like a fresh brokk-line with no saved token: it needs a QR login.
      a = {
        health: "needs_login",
        login: { state: "idle", startedAt },
        heartbeatsOn: false,
        lastExchangeAt: null,
      };
      accounts.set(account, a);
    }
    return a;
  }
  /** Messages sent, by proposal id: a repeat answers `already_applied`. */
  const sent = new Map<
    string,
    {
      account: string;
      messageId: string;
      chatId: string;
      text: string;
      encrypted: boolean;
      mentions: unknown;
    }
  >();
  let sendFailure: ErrorCode | undefined;
  let plainOnly = false;
  const on = () => [...accounts].filter(([, a]) => a.heartbeatsOn);

  function database(): DbClient {
    if (!options.db) throw new NoDatabase();
    return options.db;
  }

  async function heartbeat(account: string, at: Date): Promise<void> {
    // Without a database the fake still logs in; it only writes nothing.
    if (!options.db) return;
    await insertHeartbeat(options.db.db, INTEGRATION, account, at);
    stateOf(account).lastExchangeAt = at.toISOString();
  }

  function restartTimer(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (intervalMs <= 0 || on().length === 0) return;
    timer = setInterval(() => {
      for (const [account] of on()) heartbeat(account, now()).catch(() => {});
    }, intervalMs);
    timer.unref();
  }

  async function setHeartbeats(
    value: boolean,
    account: string = FIRST_ACCOUNT,
  ): Promise<void> {
    stateOf(account).heartbeatsOn = value;
    restartTimer();
    if (value) await heartbeat(account, now());
  }

  async function advance(ms: number): Promise<void> {
    const from = now().getTime();
    offsetMs += ms;
    for (const [account] of on()) {
      for (let t = from + MINUTE; t <= from + ms; t += MINUTE) {
        await heartbeat(account, new Date(t));
      }
    }
  }

  async function play(script: LineScript): Promise<string[]> {
    database();
    const refs: string[] = [];
    for (const e of script.events ?? []) {
      const row = toNewEvent(e, now());
      // As brokk-line: the row first, then the file.
      await insertEvent(database().db, row);
      if (row.mediaRef) {
        await writeMediaFile(options.mediaDir, row.mediaRef, FAKE_PNG);
        refs.push(row.mediaRef);
      }
    }
    for (const h of script.heartbeats ?? []) {
      await insertHeartbeat(
        database().db,
        INTEGRATION,
        h.account ?? FIRST_ACCOUNT,
        h.at === undefined ? undefined : new Date(h.at),
      );
    }
    return refs;
  }

  const health = (a: AccountState | undefined) => ({
    state: a?.health ?? ("needs_login" as HealthState),
    lastExchangeAt: a?.lastExchangeAt ?? null,
    blockedWrites: 0,
    startedAt,
  });

  const server = createIntegrationServer({
    declaration: LINE_DECLARATION,
    token: options.token,
    // The process: listening once any account is.
    health: () =>
      health(
        [...accounts.values()].find((a) => a.health === "listening") ??
          accounts.get(FIRST_ACCOUNT),
      ),
    accountHealth: (account) => health(accounts.get(account)),
    reads: {
      // Events arrive through the fake's script, so there is nothing to fetch.
      [CHECK_IN]: () => ({ stored: 0, mode: "checkin" }),
      [FETCH_IMAGE]: (_account, input) =>
        readMediaFile(options.mediaDir, String(input["mediaRef"])),
    },
    actions: {
      async [SEND_MESSAGE](account, proposalId, fields) {
        const had = sent.get(proposalId);
        if (had)
          return {
            outcome: "already_applied",
            item: { messageId: had.messageId },
          };
        if (stateOf(account).health !== "listening")
          throw new IntegrationError("not_logged_in");
        if (sendFailure) throw new IntegrationError(sendFailure);
        if (plainOnly && fields["allowPlain"] !== true)
          throw new IntegrationError("plain_only");
        const message = {
          account,
          messageId: `sent-${proposalId}`,
          chatId: String(fields["chatId"]),
          text: String(fields["text"]),
          encrypted: !plainOnly,
          mentions: JSON.parse(String(fields["mentions"] ?? "[]")) as unknown,
        };
        sent.set(proposalId, message);
        return {
          outcome: "done",
          item: { messageId: message.messageId, encrypted: message.encrypted },
        };
      },
    },
    purge: (before) => purgeMediaBefore(options.mediaDir, before),
    login: {
      start(account, replace) {
        const a = stateOf(account);
        if (["starting", "qr", "pin"].includes(a.login.state)) {
          throw new IntegrationError("login_in_progress");
        }
        if (a.login.state === "logged_in" && !replace) {
          throw new IntegrationError("already_logged_in");
        }
        a.login = {
          state: "qr",
          qrUrl: FAKE_QR_URL,
          startedAt: now().toISOString(),
        };
        a.health = "logging_in";
        return a.login;
      },
      get: (account) => stateOf(account).login,
      cancel(account) {
        const a = stateOf(account);
        a.login = {
          state: "failed",
          error: "cancelled",
          startedAt: a.login.startedAt,
        };
        a.health = "needs_login";
        return a.login;
      },
    },
    // brokk deleted the user: signed out, no more heartbeats, state gone.
    async forget(account) {
      if (!accounts.has(account)) return;
      await setHeartbeats(false, account);
      accounts.delete(account);
    },
  });

  async function control(path: string, body: Record<string, unknown>) {
    const account = body["account"] ?? FIRST_ACCOUNT;
    if (!isAccount(account))
      return json(400, { error: "bad_input", field: "account" });
    const a = stateOf(account);
    switch (path) {
      case "/fake/login/scan":
        if (a.login.state !== "qr") return json(409, { error: "wrong_state" });
        a.login = { state: "pin", pin: FAKE_PIN, startedAt: a.login.startedAt };
        return json(200, { ok: true });
      case "/fake/login/confirm":
        if (a.login.state !== "pin") return json(409, { error: "wrong_state" });
        a.login = { state: "logged_in", startedAt: a.login.startedAt };
        a.health = "listening";
        await setHeartbeats(true, account);
        return json(200, { ok: true });
      case "/fake/heartbeats":
        if (typeof body["on"] !== "boolean") {
          return json(400, { error: "bad_input", field: "on" });
        }
        await setHeartbeats(body["on"], account);
        return json(200, { ok: true });
      case "/fake/clock": {
        if (typeof body["advanceMs"] === "number") {
          await advance(body["advanceMs"]);
        } else if (typeof body["set"] === "string") {
          const to = Date.parse(body["set"]);
          if (Number.isNaN(to))
            return json(400, { error: "bad_input", field: "set" });
          await advance(to - now().getTime());
        } else {
          return json(400, { error: "bad_input" });
        }
        return json(200, { now: now().toISOString() });
      }
      case "/fake/events":
        return json(200, { mediaRefs: await play(body as LineScript) });
      case "/fake/state":
        if (!HEALTH_STATES.includes(body["state"] as HealthState)) {
          return json(400, { error: "bad_input", field: "state" });
        }
        a.health = body["state"] as HealthState;
        return json(200, { ok: true });
      case "/fake/sent":
        return json(200, {
          messages: [...sent.values()].filter((m) => m.account === account),
        });
      case "/fake/sends":
        if (typeof body["plainOnly"] === "boolean") {
          plainOnly = body["plainOnly"];
          return json(200, { ok: true });
        }
        if (body["fail"] !== null && !isErrorCode(body["fail"]))
          return json(400, { error: "bad_input", field: "fail" });
        sendFailure = body["fail"] ?? undefined;
        return json(200, { ok: true });
      case "/fake/reset":
        accounts.clear();
        sent.clear();
        sendFailure = undefined;
        plainOnly = false;
        restartTimer();
        offsetMs = 0;
        return json(200, { ok: true });
      default:
        return json(404, { error: "not_found" });
    }
  }

  async function handle(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/fake/")) return server.handle(request);
    if (request.method !== "POST") return json(404, { error: "not_found" });
    let body: Record<string, unknown> = {};
    try {
      const text = await request.text();
      if (text.trim()) body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return json(400, { error: "bad_input" });
    }
    try {
      return await control(pathname, body ?? {});
    } catch (error) {
      if (error instanceof NoDatabase)
        return json(503, { error: "no_database" });
      return json(500, { error: "internal" });
    }
  }

  return {
    handle,
    listener: toNodeListener(handle),
    now,
    advance,
    play,
    setHeartbeats,
    close() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}

if (import.meta.main) {
  const token =
    process.env["LINE_FAKE_TOKEN"] ?? process.env["BROKK_LINE_API_TOKEN"];
  if (!token) {
    console.error("line-fake: LINE_FAKE_TOKEN must be set (hex, 64 or more)");
    process.exit(1);
  }
  const ownerUrl = process.env["BROKK_DATABASE_URL"];
  const password = process.env["BROKK_DB_EVENT_SOURCE_PASSWORD"];
  const db =
    ownerUrl && password ? connectAsEventSource(ownerUrl, password) : undefined;
  const mediaDir =
    process.env["LINE_FAKE_MEDIA_DIR"] ??
    (await mkdtemp(join(tmpdir(), "line-fake-media-")));
  const fake = createLineFake({ token, mediaDir, ...(db ? { db } : {}) });
  const scriptPath = process.env["LINE_FAKE_SCRIPT"];
  if (scriptPath) {
    const script = await loadScript(scriptPath);
    await fake.play(script);
    console.log(
      `line-fake: played ${script.events?.length ?? 0} events, ${script.heartbeats?.length ?? 0} heartbeats`,
    );
  }
  const port = Number(process.env["LINE_FAKE_PORT"] ?? 8091);
  const host = process.env["LINE_FAKE_HOST"] ?? "0.0.0.0";
  const http = createServer(fake.listener);
  http.listen(port, host, () => {
    console.log(`line-fake: listening on ${host}:${port}`);
  });
  const stop = () => {
    fake.close();
    http.close();
    void db?.close();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
