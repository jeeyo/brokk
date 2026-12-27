// Puts brokk-caldav together: the CalDAV client, the two collections, the
// reads and actions behind @brokk/integration-api's server, and the health
// loop that checks Radicale every BROKK_CALDAV_HEALTH_SECONDS.
//
// Phase 11 step 4: one sign-in per brokk account (user id). Each account
// has its own client and collections, under the principal of the Radicale
// user it signed in as (`/<user>/`), and its sign-in is kept in
// <stateDir>/accounts/<account>/login.json.
import {
  CALDAV_DECLARATION,
  CredentialFile,
  FIRST_ACCOUNT,
  IntegrationError,
  accountDir,
  createIntegrationServer,
  ensureAccountDir,
  isAccount,
  listAccounts,
  migrateLegacyState,
  removeAccountDir,
  type HealthState,
  type IntegrationHealth,
  type IntegrationServer,
  type LoginCredentials,
  type LoginHandlers,
  type LoginStatus,
} from "@brokk/integration-api";
import { errorType, getLogger } from "@brokk/telemetry";
import { createActions } from "./actions.js";
import { CaldavClient, type FetchLike } from "./client.js";
import { Collections } from "./collections.js";
import { SEGMENT, type Settings } from "./config.js";
import { createInstruments } from "./instruments.js";
import { createReads } from "./reads.js";

export type AppSettings = Pick<
  Settings,
  | "apiToken"
  | "radicaleUrl"
  | "eventsCollection"
  | "tasksCollection"
  | "timeoutMs"
  | "healthSeconds"
  | "timeZone"
>;

/** The file a single-account brokk-caldav kept directly under stateDir. */
const LEGACY_FILES = ["login.json"] as const;

export interface CaldavAppOptions {
  settings: AppSettings & {
    /** Where the web sign-ins are kept; without it, a sign-in lasts until stop (tests). */
    stateDir?: string;
  };
  /** The first admin's account signed in from the start (tests); otherwise the saved sign-ins. */
  credentials?: LoginCredentials;
  /**
   * The principal a Radicale user works under. Default: the user's own
   * (`/<user>/`). Tests of a delegated account (the local stack's `brokk`,
   * which writes under `/owner/`) pass their own.
   */
  principalOf?: (user: string) => string;
  /** Default: the global fetch. */
  fetch?: FetchLike;
  now?: () => Date;
}

export interface CaldavApp {
  server: IntegrationServer;
  /** The account's client (the first admin's by default); made signed out when there is none. */
  client(account?: string): CaldavClient;
  /** The account's collections, once it has signed in. */
  collections(account?: string): Collections | undefined;
  /** Checks Radicale once for the account (and makes sure of its collections); resolves to its new state. */
  check(account?: string): Promise<HealthState>;
  /** Moves a single-account state dir, restores the saved sign-ins, checks each, then starts the timer. */
  start(): Promise<void>;
  stop(): void;
  /** The account's health, as GET /v1/accounts/{account}/health gives it. */
  health(account?: string): IntegrationHealth;
}

/** One account's sign-in, collections and last check. */
interface Account {
  client: CaldavClient;
  collections: Collections | undefined;
  file: CredentialFile | undefined;
  state: HealthState;
  collectionsReady: boolean;
  lastExchangeAt: Date | null;
  checking: Promise<HealthState> | null;
  user: string | undefined;
  last: LoginStatus;
  signingIn: boolean;
}

export function createCaldavApp(options: CaldavAppOptions): CaldavApp {
  const { settings } = options;
  const now = options.now ?? (() => new Date());
  const principalOf = options.principalOf ?? ((user: string) => user);
  const log = getLogger("caldav");
  const startedAt = now();
  const stateDir = settings.stateDir;

  /** The last answer from Radicale, for any account (the gauge and the process health). */
  let reachable: boolean | null = null;
  /** Whether Radicale answered at all at the last check (a refusal counts). */
  let answering: boolean | null = null;
  let timer: NodeJS.Timeout | undefined;
  const accounts = new Map<string, Account>();

  const instruments = createInstruments(() => (reachable ? 1 : 0));

  function newClient(credentials?: LoginCredentials): CaldavClient {
    return new CaldavClient({
      baseUrl: settings.radicaleUrl,
      ...(credentials ? { credentials } : {}),
      timeoutMs: settings.timeoutMs,
      instruments,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  function collectionsFor(client: CaldavClient, user: string): Collections {
    return new Collections(client, {
      owner: principalOf(user),
      events: settings.eventsCollection,
      tasks: settings.tasksCollection,
    });
  }

  function accountFor(account: string): Account {
    const have = accounts.get(account);
    if (have) return have;
    const a: Account = {
      client: newClient(),
      collections: undefined,
      file: stateDir
        ? new CredentialFile(accountDir(stateDir, account))
        : undefined,
      state: "needs_login",
      collectionsReady: false,
      lastExchangeAt: null,
      checking: null,
      user: undefined,
      last: { state: "idle", startedAt: now().toISOString() },
      signingIn: false,
    };
    accounts.set(account, a);
    return a;
  }

  /** Signs the account in with credentials already checked (or saved). */
  function signIn(a: Account, c: LoginCredentials, at: string): void {
    a.client.setCredentials(c);
    a.collections = collectionsFor(a.client, c.user);
    a.user = c.user;
    a.last = { state: "logged_in", startedAt: at, user: c.user };
    a.collectionsReady = false;
    a.state = "connecting";
  }

  if (options.credentials)
    signIn(accountFor(FIRST_ACCOUNT), options.credentials, now().toISOString());

  function setReachable(ok: boolean, status?: number) {
    if (reachable === ok) return;
    reachable = ok;
    if (ok) log.info("caldav.radicale_reachable");
    else {
      log.warn(
        "caldav.radicale_unreachable",
        status !== undefined ? { "caldav.status": status } : {},
      );
    }
  }

  async function checkOnce(account: string, a: Account): Promise<HealthState> {
    const collections = a.collections;
    if (!a.client.signedIn || !collections) {
      a.state = "needs_login";
      return a.state;
    }
    try {
      const status = await a.client.propfind0(collections.owner);
      const ok = status === 207 || status === 200;
      if (status === 401 || status === 403) {
        // Radicale refused the account: the user signs in again on the web.
        answering = true;
        setReachable(false, status);
        a.state = "needs_login";
        return a.state;
      }
      answering = true;
      setReachable(ok, status);
      if (ok) {
        a.lastExchangeAt = now();
        if (!a.collectionsReady) {
          const r = await collections.ensure();
          if (r.created.length > 0) {
            log.info("caldav.collections_created", {
              "user.id": account,
              results: r.created.length,
            });
          }
          if (r.missing.length > 0) {
            log.warn("caldav.collections_missing", {
              "user.id": account,
              results: r.missing.length,
            });
          } else {
            a.collectionsReady = true;
          }
        }
      }
      a.state = ok && a.collectionsReady ? "listening" : "connecting";
      // Signed out while this check ran.
      if (!a.client.signedIn) a.state = "needs_login";
    } catch (error) {
      answering = false;
      setReachable(false);
      log.debug("caldav.check_failed", { "error.type": errorType(error) });
      a.state = "connecting";
    }
    return a.state;
  }

  function check(account: string = FIRST_ACCOUNT): Promise<HealthState> {
    const a = accounts.get(account);
    if (!a) return Promise.resolve("needs_login");
    if (!a.checking) {
      a.checking = checkOnce(account, a).finally(() => {
        a.checking = null;
      });
    }
    return a.checking;
  }

  async function checkAll(): Promise<void> {
    await Promise.all([...accounts.keys()].map((id) => check(id)));
  }

  function loginStatus(a: Account | undefined): LoginStatus {
    if (!a) return { state: "idle", startedAt: startedAt.toISOString() };
    if (a.user !== undefined && a.client.signedIn)
      return { state: "logged_in", startedAt: a.last.startedAt, user: a.user };
    return a.last.state === "logged_in"
      ? { state: "idle", startedAt: a.last.startedAt }
      : a.last;
  }

  /** Checks the account against its principal before it is saved. */
  async function trial(
    c: LoginCredentials,
  ): Promise<"ok" | "refused" | "network"> {
    const t = new CaldavClient({
      baseUrl: settings.radicaleUrl,
      credentials: c,
      timeoutMs: settings.timeoutMs,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    try {
      const status = await t.propfind0(principalOf(c.user));
      if (status === 207 || status === 200) return "ok";
      // 404: the account works but cannot see its principal.
      return status === 401 || status === 403 || status === 404
        ? "refused"
        : "network";
    } catch {
      return "network";
    }
  }

  /** The account's client and collections, for a read or an action. */
  function depsFor(account: string) {
    const a = accounts.get(account);
    if (!a?.client.signedIn || !a.collections)
      throw new IntegrationError("not_logged_in");
    return {
      client: a.client,
      collections: a.collections,
      zone: settings.timeZone,
      now,
    };
  }

  const login: LoginHandlers = {
    async start(account, replace, credentials) {
      if (!credentials) throw new IntegrationError("bad_input", "user");
      // The user name is the principal: one path segment.
      if (!SEGMENT.test(principalOf(credentials.user)))
        throw new IntegrationError("bad_input", "user");
      const existing = accounts.get(account);
      if (existing?.client.signedIn && !replace)
        throw new IntegrationError("already_logged_in");
      if (existing?.signingIn) throw new IntegrationError("login_in_progress");
      const a = accountFor(account);
      a.signingIn = true;
      const begun = now().toISOString();
      try {
        const outcome = await trial(credentials);
        if (outcome !== "ok") {
          a.last = { state: "failed", startedAt: begun, error: outcome };
          log.warn("caldav.sign_in_failed", {
            "user.id": account,
            "error.type": outcome,
          });
          return loginStatus(a);
        }
        if (stateDir) await ensureAccountDir(stateDir, account);
        await a.file?.save(credentials);
        // After any check in progress, which ran with the old sign-in.
        await (a.checking ?? Promise.resolve());
        signIn(a, credentials, begun);
        log.info("caldav.signed_in", { "user.id": account });
        // Check now, so the health read right after the sign-in is current.
        await check(account);
        return loginStatus(a);
      } finally {
        a.signingIn = false;
      }
    },
    get: (account) => loginStatus(accounts.get(account)),
    async cancel(account) {
      const a = accounts.get(account);
      if (a) {
        a.client.setCredentials(undefined);
        await (a.checking ?? Promise.resolve());
        accounts.delete(account);
      }
      if (stateDir) await removeAccountDir(stateDir, account);
      log.info("caldav.signed_out", { "user.id": account });
      return { state: "idle", startedAt: now().toISOString() };
    },
  };

  function health(account: string = FIRST_ACCOUNT): IntegrationHealth {
    const a = accounts.get(account);
    return {
      state: a?.state ?? "needs_login",
      lastExchangeAt: a?.lastExchangeAt?.toISOString() ?? null,
      blockedWrites: 0,
      startedAt: startedAt.toISOString(),
    };
  }

  /** The process: listening unless Radicale stopped answering at the last check of any account. */
  function processHealth(): IntegrationHealth {
    let last: Date | null = null;
    for (const a of accounts.values())
      if (a.lastExchangeAt && (!last || a.lastExchangeAt > last))
        last = a.lastExchangeAt;
    return {
      state: answering === false ? "connecting" : "listening",
      lastExchangeAt: last?.toISOString() ?? null,
      blockedWrites: 0,
      startedAt: startedAt.toISOString(),
    };
  }

  const server = createIntegrationServer({
    declaration: CALDAV_DECLARATION,
    login,
    token: settings.apiToken,
    health: processHealth,
    accountHealth: (account) => health(account),
    reads: createReads(depsFor),
    actions: createActions(depsFor),
  });

  return {
    server,
    client: (account = FIRST_ACCOUNT) => accountFor(account).client,
    collections: (account = FIRST_ACCOUNT) =>
      accounts.get(account)?.collections,
    check,
    health,
    async start() {
      if (stateDir && !options.credentials) {
        const moved = await migrateLegacyState(stateDir, LEGACY_FILES);
        if (moved.length > 0)
          log.info("caldav.legacy_state_moved", { count: moved.length });
        for (const account of await listAccounts(stateDir)) {
          if (!isAccount(account)) continue;
          const saved = await new CredentialFile(
            accountDir(stateDir, account),
          ).read();
          if (saved) signIn(accountFor(account), saved, now().toISOString());
        }
      }
      await checkAll();
      timer = setInterval(() => void checkAll(), settings.healthSeconds * 1000);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
