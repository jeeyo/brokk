// brokk-freshrss put together, with its outside parts passed in: the
// Google Reader client and the two inserts. main.ts passes the real ones;
// tests pass a fake FreshRSS and in-memory inserts.
//
// Phase 11 step 4: one sign-in per brokk account (user id). Each account
// has its own client, poller, position and credential file under
// <stateDir>/accounts/<account>/, and its articles are written with its
// account, so one user's bots never see another's feeds.

import {
  CredentialFile,
  FRESHRSS_DECLARATION,
  IntegrationError,
  SUBSCRIPTIONS,
  accountDir,
  createIntegrationServer,
  ensureAccountDir,
  listAccounts,
  migrateLegacyState,
  removeAccountDir,
  type IntegrationEvent,
  type IntegrationHealth,
  type IntegrationServer,
  type LoginCredentials,
  type LoginHandlers,
  type LoginStatus,
} from "@brokk/integration-api";
import { errorType, getLogger } from "@brokk/telemetry";
import { GreaderError, type GreaderClient } from "./greader.js";
import { Poller } from "./poller.js";
import type { Settings } from "./settings.js";

/** The files a single-account brokk-freshrss kept directly under stateDir. */
const LEGACY_FILES = ["login.json", "position.json"] as const;

export interface FreshrssAppDeps {
  settings: Pick<
    Settings,
    "apiToken" | "stateDir" | "pollSeconds" | "firstLookbackHours"
  >;
  /** A new client for one account, signed out until its sign-in is set. */
  makeClient: () => GreaderClient;
  /** Builds a client to check new credentials before they are saved. */
  trialClient: (c: LoginCredentials) => GreaderClient;
  insertEvents(events: IntegrationEvent[]): Promise<void>;
  insertHeartbeat(account: string): Promise<void>;
  now?: () => Date;
  heartbeatMs?: number;
}

/** One account's sign-in and polling. */
interface Account {
  client: GreaderClient;
  poller: Poller;
  file: CredentialFile;
  user: string | undefined;
  last: LoginStatus;
  checking: boolean;
}

export interface FreshrssApp {
  server: IntegrationServer;
  /** The account's poller (made, signed out, when there is none yet). */
  poller(account: string): Poller;
  /** The account's health, as GET /v1/accounts/{account}/health gives it. */
  health(account: string): IntegrationHealth;
  /** Moves a single-account state dir, restores every saved sign-in, then starts polling. */
  start(): Promise<void>;
  stop(): Promise<void>;
}

const log = getLogger("login");

export function createFreshrssApp(deps: FreshrssAppDeps): FreshrssApp {
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const stateDir = deps.settings.stateDir;
  const accounts = new Map<string, Account>();
  let started = false;

  function accountFor(account: string): Account {
    const have = accounts.get(account);
    if (have) return have;
    const dir = accountDir(stateDir, account);
    const client = deps.makeClient();
    const poller = new Poller({
      account,
      client,
      stateDir: dir,
      pollSeconds: deps.settings.pollSeconds,
      firstLookbackHours: deps.settings.firstLookbackHours,
      insertEvents: deps.insertEvents,
      insertHeartbeat: () => deps.insertHeartbeat(account),
      now,
      ...(deps.heartbeatMs !== undefined
        ? { heartbeatMs: deps.heartbeatMs }
        : {}),
    });
    const a: Account = {
      client,
      poller,
      file: new CredentialFile(dir),
      user: undefined,
      last: { state: "idle", startedAt: now().toISOString() },
      checking: false,
    };
    accounts.set(account, a);
    if (started) poller.start();
    return a;
  }

  function status(a: Account | undefined): LoginStatus {
    if (!a) return { state: "idle", startedAt: startedAt.toISOString() };
    return a.user !== undefined && a.client.signedIn
      ? { state: "logged_in", startedAt: a.last.startedAt, user: a.user }
      : a.last.state === "logged_in"
        ? { state: "idle", startedAt: a.last.startedAt }
        : a.last;
  }

  function health(account: string): IntegrationHealth {
    const a = accounts.get(account);
    return {
      state: a && a.client.signedIn ? a.poller.health() : "needs_login",
      lastExchangeAt:
        a?.poller.lastOkAt === undefined
          ? null
          : new Date(a.poller.lastOkAt).toISOString(),
      blockedWrites: a?.client.blockedWrites ?? 0,
      startedAt: startedAt.toISOString(),
    };
  }

  /** At start: one account's saved sign-in, if any (the first poll checks it). */
  async function restore(account: string): Promise<void> {
    const saved = await new CredentialFile(
      accountDir(stateDir, account),
    ).read();
    if (!saved) return;
    const a = accountFor(account);
    a.client.setCredentials(saved);
    a.user = saved.user;
    a.last = {
      state: "logged_in",
      startedAt: now().toISOString(),
      user: a.user,
    };
  }

  /**
   * The web sign-in (login "password"): the user name and API password are
   * checked with ClientLogin before they are saved; a refusal leaves the
   * saved ones as they were. Cancel signs out: the account's directory,
   * with its sign-in and position, is removed.
   */
  const login: LoginHandlers = {
    async start(account, replace, credentials) {
      if (!credentials) throw new IntegrationError("bad_input", "user");
      const existing = accounts.get(account);
      if (existing?.client.signedIn && !replace)
        throw new IntegrationError("already_logged_in");
      if (existing?.checking) throw new IntegrationError("login_in_progress");
      const a = accountFor(account);
      a.checking = true;
      const begun = now().toISOString();
      try {
        await deps.trialClient(credentials).login();
        await ensureAccountDir(stateDir, account);
        await a.file.save(credentials);
        a.client.setCredentials(credentials);
        a.user = credentials.user;
        a.last = { state: "logged_in", startedAt: begun, user: a.user };
        log.info("freshrss.signed_in", { "user.id": account });
        void a.poller.pollSoon();
      } catch (err) {
        if (err instanceof IntegrationError) throw err;
        const error =
          err instanceof GreaderError
            ? err.failure === "refused"
              ? "refused"
              : "network"
            : "internal";
        a.last = { state: "failed", startedAt: begun, error };
        log.warn("freshrss.sign_in_failed", {
          "user.id": account,
          "error.type":
            err instanceof GreaderError ? err.failure : errorType(err),
        });
      } finally {
        a.checking = false;
      }
      return status(a);
    },
    get: (account) => status(accounts.get(account)),
    async cancel(account) {
      const a = accounts.get(account);
      if (a) {
        a.client.setCredentials(undefined);
        a.poller.signedOut();
        await a.poller.stop();
        accounts.delete(account);
      }
      await removeAccountDir(stateDir, account);
      log.info("freshrss.signed_out", { "user.id": account });
      return { state: "idle", startedAt: now().toISOString() };
    },
  };

  const server = createIntegrationServer({
    login,
    declaration: FRESHRSS_DECLARATION,
    token: deps.settings.apiToken,
    // The process: up and serving. Each account's own state is accountHealth.
    health: () => {
      let lastOk: number | undefined;
      let blockedWrites = 0;
      for (const a of accounts.values()) {
        blockedWrites += a.client.blockedWrites;
        const at = a.poller.lastOkAt;
        if (at !== undefined && (lastOk === undefined || at > lastOk))
          lastOk = at;
      }
      return {
        state: "listening",
        lastExchangeAt:
          lastOk === undefined ? null : new Date(lastOk).toISOString(),
        blockedWrites,
        startedAt: startedAt.toISOString(),
      };
    },
    accountHealth: health,
    reads: {
      [SUBSCRIPTIONS]: async (account) => {
        const a = accounts.get(account);
        if (!a?.client.signedIn) throw new IntegrationError("not_logged_in");
        try {
          return { subscriptions: await a.client.subscriptions() };
        } catch (err) {
          if (err instanceof GreaderError && err.failure === "refused")
            throw new IntegrationError("not_logged_in");
          throw new IntegrationError("upstream_unavailable");
        }
      },
    },
  });

  return {
    server,
    poller: (account) => accountFor(account).poller,
    health,
    async start() {
      const moved = await migrateLegacyState(stateDir, LEGACY_FILES);
      if (moved.length > 0)
        log.info("freshrss.legacy_state_moved", { count: moved.length });
      for (const account of await listAccounts(stateDir))
        await restore(account);
      started = true;
      for (const a of accounts.values()) a.poller.start();
    },
    async stop() {
      started = false;
      await Promise.all([...accounts.values()].map((a) => a.poller.stop()));
    },
  };
}
