// brokk-line put together, with its outside parts passed in: the LINE
// connector, the two inserts and the exit. main.ts passes LINEJS, the
// database and process.exit; tests pass a scripted LINE and in-memory
// inserts, so they run without LINE or a database.
//
// Phase 11 step 4: one LINE account per brokk account (user id), with no
// cap. Each has its own session, liveness, state files
// (<stateDir>/accounts/<id>/) and media (<mediaDir>/accounts/<id>/), and
// its events are written with its account. Check-ins run one at a time
// across all accounts, in one queue.

import {
  FIRST_ACCOUNT,
  IntegrationError,
  accountDir,
  listAccounts,
  migrateLegacyState,
  removeAccountDir,
  type CheckInResult,
  type IntegrationEvent,
  type IntegrationHealth,
  type IntegrationServer,
} from "@brokk/integration-api";
import { readdir } from "node:fs/promises";
import { errorType, getLogger } from "@brokk/telemetry";
import { Heartbeat, Liveness } from "./heartbeat.js";
import { createLineServer } from "./http.js";
import { createInstruments, type LineInstruments } from "./instruments.js";
import type { LineConnector, LineSession } from "./line-client.js";
import { Listener, type ListenEnd } from "./listener.js";
import { createLoginHandlers } from "./login-routes.js";
import { NameCache } from "./mapping.js";
import { Media } from "./media.js";
import { recover, rememberBoxes } from "./recover.js";
import { Sender } from "./sends.js";
import { SessionManager } from "./session.js";
import type { Settings } from "./settings.js";
import { StateFiles } from "./state.js";
import { EventWriter } from "./store.js";

const log = getLogger("main");

/** How long a stopping process waits for held events to be stored. */
export const DRAIN_MS = 30_000;
/** One sync request in a check-in waits this long for LINE's answer. */
export const CHECK_IN_SYNC_MS = 5_000;
/** At most this many sync requests (of up to 100 operations) per check-in. */
export const CHECK_IN_ROUNDS = 50;
/** After a failed check-in, brokk-line tries again this often until one works. */
export const CHECK_IN_RETRY_MS = 300_000;

/** The files a single-account brokk-line kept directly under stateDir. */
export const LEGACY_STATE_FILES = [
  "authtoken",
  "linejs-storage.json",
  "sync.json",
  "recover.json",
] as const;

export interface LineAppDeps {
  settings: Pick<
    Settings,
    "apiToken" | "stateDir" | "mediaDir" | "mediaMaxBytes" | "recover"
  > &
    Partial<Pick<Settings, "mode">>;
  /** The LINE connector for one account, with its state files (LINEJS's storage). */
  connectorFor(account: string, state: StateFiles): LineConnector;
  insertEvent(event: IntegrationEvent): Promise<void>;
  /** One heartbeat row for `line` and the account at the database's now(). */
  insertHeartbeat(account: string): Promise<void>;
  /** Ends the process. Code 1: Kubernetes restarts it. */
  exit(code: number): void;
  now?: () => Date;
  heartbeatIntervalMs?: number;
  insertRetryMs?: number;
  stallMs?: number;
  stallCheckMs?: number;
  maxHeld?: number;
  drainMs?: number;
  mediaRetryDelayMs?: number;
  checkInSyncMs?: number;
  checkInRetryMs?: number;
}

/** One brokk account's LINE: its session, liveness, files and listener. */
export interface LineAccount {
  readonly id: string;
  sessions: SessionManager;
  liveness: Liveness;
  media: Media;
  state: StateFiles;
  /** The listener of the current session, if any (tests). */
  readonly listener: Listener | undefined;
  readonly writer: EventWriter | undefined;
  /** Fetches and stores what arrived since the last check-in (check-in mode). */
  checkIn(): Promise<CheckInResult>;
}

export interface LineApp {
  server: IntegrationServer;
  instruments: LineInstruments;
  /** The account (the first admin's by default); made, signed out, when there is none. */
  account(id?: string): LineAccount;
  /** The accounts there are. */
  accounts(): string[];
  // The first admin's account, as a single-account brokk-line had (tests).
  readonly sessions: SessionManager;
  readonly liveness: Liveness;
  readonly media: Media;
  readonly state: StateFiles;
  readonly listener: Listener | undefined;
  readonly writer: EventWriter | undefined;
  /** Moves a single-account state, then logs every account in with its saved token. */
  start(): Promise<void>;
  /** SIGTERM: stop listening, store what is held, save the positions. */
  stop(): Promise<void>;
  /** The account's check-in (the first admin's by default), after any other account's. */
  checkIn(account?: string): Promise<CheckInResult>;
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    p,
    new Promise((r) => {
      timer = setTimeout(r, ms);
    }),
  ]);
  clearTimeout(timer);
}

/** An account's own parts, and what the app needs to drive it. */
interface AccountParts extends LineAccount {
  sender: Sender;
  checkInOnce(): Promise<CheckInResult>;
  /** Stores what it can within drainMs, saves the position of stored events only. */
  drain(): Promise<void>;
  stopRetry(): void;
}

export function createLineApp(deps: LineAppDeps): LineApp {
  // Tests that do not name a mode keep the always-connected behaviour.
  const mode = deps.settings.mode ?? "live";
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const drainMs = deps.drainMs ?? DRAIN_MS;
  const { stateDir, mediaDir } = deps.settings;
  const accounts = new Map<string, AccountParts>();

  // The gauges carry no account: connected while every logged-in account
  // receives, and the oldest exchange of any.
  const instruments = createInstruments({
    connected: () => {
      const live = [...accounts.values()].filter(
        (a) => a.sessions.health === "listening",
      );
      return live.length > 0 && live.every((a) => a.liveness.receiving())
        ? 1
        : 0;
    },
    lastExchangeAgeSeconds: () => {
      let oldest: number | undefined;
      for (const a of accounts.values()) {
        const age = a.liveness.lastExchangeAgeSeconds();
        if (age !== undefined && (oldest === undefined || age > oldest))
          oldest = age;
      }
      return oldest;
    },
  });

  let exiting = false;
  let stopped = false;

  async function drainAll(): Promise<void> {
    await Promise.all([...accounts.values()].map((a) => a.drain()));
  }

  /** Live mode: a stream that ends exits the process (Kubernetes restarts it). */
  async function fatal(reason: string): Promise<void> {
    if (exiting) return;
    exiting = true;
    log.error("line.exiting", { "error.type": reason });
    try {
      await drainAll();
    } finally {
      deps.exit(1);
    }
  }

  /** Check-ins run one at a time, across every account. */
  let queue: Promise<unknown> = Promise.resolve();

  function checkIn(account: string = FIRST_ACCOUNT): Promise<CheckInResult> {
    if (mode === "live") return Promise.resolve({ stored: 0, mode });
    const run = queue.then(() => {
      const a = accounts.get(account);
      if (!a) throw new IntegrationError("not_logged_in");
      return a.checkInOnce();
    });
    queue = run.catch(() => undefined);
    return run;
  }

  function createAccount(id: string): AccountParts {
    const liveness = new Liveness(() => now().getTime());
    const state = new StateFiles(accountDir(stateDir, id));
    const media = new Media({
      dir: accountDir(mediaDir, id),
      maxBytes: deps.settings.mediaMaxBytes,
      downloads: instruments.mediaDownloads,
      bytes: instruments.mediaBytes,
      purgedFiles: instruments.purgedFiles,
      ...(deps.mediaRetryDelayMs !== undefined
        ? { retryDelayMs: deps.mediaRetryDelayMs }
        : {}),
    });
    const insertHeartbeat = () => deps.insertHeartbeat(id);

    let current: { listener: Listener; writer: EventWriter } | undefined;
    let prepared: { listener: Listener; writer: EventWriter } | undefined;

    async function drain(): Promise<void> {
      if (!current) return;
      await within(current.writer.idle(), drainMs);
      current.writer.stop();
      await current.listener.flushSync();
    }

    async function prepare(session: LineSession): Promise<void> {
      const names = new NameCache(session, () => now().getTime());
      let listener: Listener | undefined = undefined;
      const writer = new EventWriter({
        insert: (event) => deps.insertEvent({ ...event, account: id }),
        onStored: (op) => listener?.operationStored(op),
        onOverflow: () => void fatal("held_events_overflow"),
        ...(deps.insertRetryMs !== undefined
          ? { retryMs: deps.insertRetryMs }
          : {}),
        ...(deps.maxHeld !== undefined ? { maxHeld: deps.maxHeld } : {}),
      });
      const created = new Listener({
        session,
        writer,
        names,
        liveness,
        saveSync: (data) => state.writeSync(data),
        downloadImage: (ref, message) =>
          void media.download(ref, () => message.getData()),
        now,
        eventsReceived: instruments.eventsReceived,
        storeDelay: instruments.storeDelay,
        ...(deps.stallMs !== undefined ? { stallMs: deps.stallMs } : {}),
        ...(deps.stallCheckMs !== undefined
          ? { stallCheckMs: deps.stallCheckMs }
          : {}),
      });
      listener = created;
      // Before the first listen: LINE resumes from the saved position.
      created.prepare(await state.readSync());
      prepared = { listener: created, writer };
      current = prepared;
    }

    function newHeartbeat(): Heartbeat {
      return new Heartbeat({
        liveness,
        insert: insertHeartbeat,
        counter: instruments.heartbeats,
        ...(deps.heartbeatIntervalMs !== undefined
          ? { intervalMs: deps.heartbeatIntervalMs }
          : {}),
      });
    }

    let checkInSession: LineSession | undefined;

    /** Check-in mode: logged in, nothing open; heartbeats until stopped. */
    async function idle(
      session: LineSession,
      signal: AbortSignal,
    ): Promise<ListenEnd> {
      const heartbeat = newHeartbeat();
      liveness.setCheckInMode();
      liveness.setListening(true);
      checkInSession = session;
      heartbeat.start();
      // The first one now, so a new login shows as connected at once.
      void heartbeat.tick();
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      heartbeat.stop();
      liveness.setListening(false);
      if (checkInSession === session) checkInSession = undefined;
      return "stopped";
    }

    let retry: NodeJS.Timeout | undefined;

    /** A failed check-in is tried again by itself, so the heartbeats come back without waiting for the next run. */
    function retryLater(): void {
      if (retry) return;
      retry = setTimeout(() => {
        retry = undefined;
        if (!checkInSession) return;
        checkIn(id).catch(() => undefined);
      }, deps.checkInRetryMs ?? CHECK_IN_RETRY_MS);
      retry.unref();
    }

    async function checkInOnce(): Promise<CheckInResult> {
      const session = checkInSession;
      const own = current;
      if (!session || !own) throw new IntegrationError("not_logged_in");
      const syncMs = deps.checkInSyncMs ?? CHECK_IN_SYNC_MS;
      let stored = 0;
      let fullSync = false;
      try {
        for (let round = 0; round < CHECK_IN_ROUNDS; round++) {
          const got = await session.syncOnce(syncMs);
          for (const op of got.operations) {
            liveness.noteExchange();
            await own.listener.handle(op);
            stored++;
          }
          fullSync ||= got.fullSync;
          if (got.caughtUp) break;
        }
        // LINE skipped ahead instead of sending what was missed: read the
        // chats that changed from their history (duplicates are ignored).
        if (fullSync) {
          stored += await recover("history", {
            session,
            listener: own.listener,
            state,
          });
        } else {
          await rememberBoxes({ session, state });
        }
        await own.listener.idle();
        await own.listener.flushSync();
      } catch (err) {
        liveness.noteCheckIn(false);
        log.warn("line.check_in_failed", {
          "user.id": id,
          "error.type": errorType(err),
        });
        retryLater();
        throw new IntegrationError("upstream_unavailable");
      }
      liveness.noteCheckIn(true);
      log.info("line.checked_in", { "user.id": id, count: stored });
      return { stored, mode };
    }

    async function run(
      session: LineSession,
      signal: AbortSignal,
    ): Promise<ListenEnd> {
      if (mode === "checkin") return idle(session, signal);
      const own = prepared;
      if (!own) throw new Error("not prepared");
      prepared = undefined;
      const heartbeat = newHeartbeat();
      const listening = own.listener.run(signal);
      await recover(deps.settings.recover, {
        session,
        listener: own.listener,
        state,
      });
      if (!signal.aborted) heartbeat.start();
      const end = await listening;
      heartbeat.stop();
      if (end !== "stopped") {
        log.error("line.stream_ended", {
          outcome: end,
          count: own.listener.unreadable,
        });
      }
      return end;
    }

    const sessions = new SessionManager({
      connector: deps.connectorFor(id, state),
      state,
      prepare,
      run,
      onStreamEnd: (end) => void fatal(`stream_${end}`),
      logins: instruments.logins,
      blockedWrites: instruments.blockedWrites,
      now,
    });

    const sender = new Sender(state, () => sessions.session);

    return {
      id,
      sender,
      sessions,
      liveness,
      media,
      state,
      get listener() {
        return current?.listener;
      },
      get writer() {
        return current?.writer;
      },
      checkIn: () => checkIn(id),
      checkInOnce,
      drain,
      stopRetry() {
        if (retry) clearTimeout(retry);
        retry = undefined;
      },
    };
  }

  function accountFor(id: string): AccountParts {
    let a = accounts.get(id);
    if (!a) {
      a = createAccount(id);
      accounts.set(id, a);
    }
    return a;
  }

  async function stopAccount(a: AccountParts): Promise<void> {
    a.stopRetry();
    await a.sessions.stop();
    await a.drain();
  }

  /** brokk deleted the user: sign out, then remove its state and media. */
  async function forget(id: string): Promise<void> {
    const a = accounts.get(id);
    if (a) {
      accounts.delete(id);
      await stopAccount(a);
    }
    await removeAccountDir(stateDir, id);
    await removeAccountDir(mediaDir, id);
    log.info("line.account_forgotten", { "user.id": id });
  }

  function accountHealth(id: string): IntegrationHealth {
    const a = accounts.get(id);
    return {
      state: a?.sessions.health ?? "needs_login",
      lastExchangeAt: a?.liveness.lastExchangeAt?.toISOString() ?? null,
      blockedWrites: a?.sessions.blockedWrites ?? 0,
      startedAt: startedAt.toISOString(),
    };
  }

  function health(): IntegrationHealth {
    let last: Date | null = null;
    let blocked = 0;
    for (const a of accounts.values()) {
      blocked += a.sessions.blockedWrites;
      const at = a.liveness.lastExchangeAt;
      if (at && (!last || at > last)) last = at;
    }
    return {
      // The process serves while it runs; each account's state is its own.
      state: stopped ? "stopped" : "listening",
      lastExchangeAt: last?.toISOString() ?? null,
      blockedWrites: blocked,
      startedAt: startedAt.toISOString(),
    };
  }

  const purger = new Media({
    dir: mediaDir,
    maxBytes: deps.settings.mediaMaxBytes,
    purgedFiles: instruments.purgedFiles,
    perAccount: true,
  });

  const server = createLineServer({
    token: deps.settings.apiToken,
    health,
    accountHealth,
    mediaDirOf: (id) => accountDir(mediaDir, id),
    checkIn,
    sendApproved: async (account, proposalId, ...message) => {
      const a = accounts.get(account);
      if (!a) throw new IntegrationError("not_logged_in");
      return a.sender.sendApproved(proposalId, ...message);
    },
    purge: (before) => purger.purge(before),
    login: createLoginHandlers({
      sessionsFor: (id) => accountFor(id).sessions,
      find: (id) => accounts.get(id)?.sessions,
      now,
    }),
    forget,
  });

  /** A single-account brokk-line's files become the first admin's. */
  async function migrate(): Promise<void> {
    const state = await migrateLegacyState(stateDir, LEGACY_STATE_FILES);
    // Media: the year directories of the YYYY/MM/DD/<file> layout.
    let years: string[] = [];
    try {
      years = (await readdir(mediaDir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && /^\d{4}$/.test(e.name))
        .map((e) => e.name);
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
    const media = await migrateLegacyState(mediaDir, years);
    if (state.length + media.length > 0)
      log.info("line.legacy_state_moved", {
        count: state.length + media.length,
      });
  }

  const first = () => accountFor(FIRST_ACCOUNT);

  return {
    server,
    instruments,
    account: (id = FIRST_ACCOUNT) => accountFor(id),
    accounts: () => [...accounts.keys()],
    get sessions() {
      return first().sessions;
    },
    get liveness() {
      return first().liveness;
    },
    get media() {
      return first().media;
    },
    get state() {
      return first().state;
    },
    get listener() {
      return first().listener;
    },
    get writer() {
      return first().writer;
    },
    checkIn,
    async start() {
      await migrate();
      // The first admin's is always there, as a single-account brokk-line's
      // was; every other account with a directory signed in once.
      const ids = new Set([FIRST_ACCOUNT, ...(await listAccounts(stateDir))]);
      for (const id of ids) {
        const a = accountFor(id);
        await a.state.ensureDir();
        await a.sessions.start();
      }
    },
    async stop() {
      stopped = true;
      try {
        await Promise.all([...accounts.values()].map((a) => stopAccount(a)));
      } catch (err) {
        log.error("line.stop_failed", { "error.type": errorType(err) });
      }
    },
  };
}
