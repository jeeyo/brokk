// The LINE session: login with the saved token at start, QR login when
// brokk-core asks, and the service state (addendum, "Login and token").
//
// *   With a saved token: log in with it. A refused token gives
//     `needs_login`; it is not retried, and a QR login never starts by
//     itself (LINEJS warns repeated logins can get an account banned). A
//     network failure is retried after 30 seconds, doubling to 10 minutes.
// *   Without a token: `needs_login`, no login attempt, no heartbeats.
// *   Every new token (also rotations after login) is written to the state
//     volume at once.
// *   The QR address and PIN are kept only in memory, for GET
//     /v1/line/login, and are never logged.

import {
  IntegrationError,
  type HealthState,
  type LoginErrorCode,
  type LoginStatus,
} from "@brokk/integration-api";
import { errorType, getLogger, type Counter } from "@brokk/telemetry";
import type { ListenEnd } from "./listener.js";
import {
  LoginError,
  type LineConnector,
  type LineSession,
  type LoginHooks,
} from "./line-client.js";
import type { StateFiles } from "./state.js";

const log = getLogger("session");

export const RETRY_FIRST_MS = 30_000;
export const RETRY_MAX_MS = 600_000;

export interface SessionManagerOptions {
  connector: LineConnector;
  state: StateFiles;
  /** Sets up listening for a new session (sync position, subscriptions). Awaited before the state becomes `listening`. */
  prepare(session: LineSession): Promise<void>;
  /**
   * Runs everything that follows: listener, recovery, heartbeat.
   * Resolves when listening ends.
   */
  run(session: LineSession, signal: AbortSignal): Promise<ListenEnd>;
  /** Listening ended without being stopped: main.ts saves and exits 1. */
  onStreamEnd(end: ListenEnd): void;
  logins?: Counter;
  blockedWrites?: Counter;
  now?: () => Date;
  retryFirstMs?: number;
  retryMaxMs?: number;
}

const IN_PROGRESS = new Set(["starting", "qr", "pin"]);

export class SessionManager {
  #health: HealthState = "stopped";
  #login: LoginStatus;
  #blocked = 0;
  #active:
    | { session: LineSession; abort: AbortController; done: Promise<void> }
    | undefined;
  #loginAbort: AbortController | undefined;
  #retryTimer: NodeJS.Timeout | undefined;
  #retryMs: number;
  #tokenWrites: Promise<void> = Promise.resolve();
  #stopping = false;
  readonly #now: () => Date;

  constructor(private readonly options: SessionManagerOptions) {
    this.#now = options.now ?? (() => new Date());
    this.#retryMs = options.retryFirstMs ?? RETRY_FIRST_MS;
    this.#login = { state: "idle", startedAt: this.#now().toISOString() };
  }

  get health(): HealthState {
    return this.#health;
  }

  get blockedWrites(): number {
    return this.#blocked;
  }

  get session(): LineSession | undefined {
    return this.#active?.session;
  }

  #setHealth(state: HealthState): void {
    if (this.#health === state) return;
    this.#health = state;
    log.info("line.service_state", { "service.state": state });
  }

  #hooks(saveTokens: () => boolean): LoginHooks {
    return {
      onAuthToken: (token) => {
        if (!saveTokens()) return;
        this.#tokenWrites = this.#tokenWrites
          .then(() => this.options.state.writeToken(token))
          .catch((err: unknown) =>
            log.error("line.token_save_failed", {
              "error.type": errorType(err),
            }),
          );
      },
      onBlockedWrite: (method) => {
        this.#blocked++;
        this.options.blockedWrites?.add(1);
        // The method name (for example talk.sendChatChecked) is not text
        // from a message; it is logged as the error type.
        log.error("line.write_blocked", { "error.type": method });
      },
    };
  }

  /** Waits for token writes started so far (tests, shutdown). */
  async flushToken(): Promise<void> {
    await this.#tokenWrites;
  }

  /** At process start: log in with the saved token, if any. */
  async start(): Promise<void> {
    const token = await this.options.state.readToken();
    if (!token) {
      this.#setHealth("needs_login");
      return;
    }
    await this.#connectWithToken(token);
  }

  async #connectWithToken(token: string): Promise<void> {
    if (this.#stopping) return;
    this.#setHealth("connecting");
    let session: LineSession;
    try {
      session = await this.options.connector.loginWithToken(
        token,
        this.#hooks(() => !this.#stopping),
      );
    } catch (err) {
      const failure = err instanceof LoginError ? err.failure : "internal";
      const type = err instanceof LoginError ? err.causeType : errorType(err);
      this.options.logins?.add(1, { outcome: failure });
      if (failure === "network") {
        const delay = this.#retryMs;
        this.#retryMs = Math.min(
          this.#retryMs * 2,
          this.options.retryMaxMs ?? RETRY_MAX_MS,
        );
        log.warn("line.login_retry", {
          "error.type": type,
          duration_ms: delay,
        });
        this.#retryTimer = setTimeout(() => {
          this.#retryTimer = undefined;
          void this.#connectWithToken(token);
        }, delay);
        return;
      }
      log.warn("line.login_refused", { "error.type": type });
      this.#setHealth("needs_login");
      return;
    }
    this.options.logins?.add(1, { outcome: "ok" });
    this.#retryMs = this.options.retryFirstMs ?? RETRY_FIRST_MS;
    await this.#begin(session);
  }

  async #begin(session: LineSession): Promise<void> {
    if (this.#stopping) {
      session.close();
      return;
    }
    await this.options.state.protectStorage().catch(() => undefined);
    await this.options.prepare(session);
    const abort = new AbortController();
    this.#setHealth("listening");
    const done = this.options
      .run(session, abort.signal)
      .catch((err: unknown) => {
        log.error("line.run_failed", { "error.type": errorType(err) });
        return "failed" as const;
      })
      .then((end) => {
        if (abort.signal.aborted || end === "stopped") return;
        this.#setHealth("connecting");
        this.options.onStreamEnd(end);
      });
    this.#active = { session, abort, done };
  }

  async #stopActive(): Promise<void> {
    const active = this.#active;
    this.#active = undefined;
    if (!active) return;
    active.abort.abort();
    active.session.close();
    await active.done;
  }

  // ---- Login routes -------------------------------------------------------

  getLogin(): LoginStatus {
    return { ...this.#login };
  }

  async startLogin(replace: boolean): Promise<LoginStatus> {
    if (IN_PROGRESS.has(this.#login.state)) {
      throw new IntegrationError("login_in_progress");
    }
    if (this.#active && !replace) {
      throw new IntegrationError("already_logged_in");
    }
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }
    const abort = new AbortController();
    this.#loginAbort = abort;
    this.#login = { state: "starting", startedAt: this.#now().toISOString() };
    this.#setHealth("logging_in");
    log.info("line.login", { "login.state": "starting" });
    if (replace) {
      await this.#stopActive();
      await this.#tokenWrites;
      await this.options.state.forgetLogin();
    }
    // A user's first login: LINEJS's storage file goes in the account's
    // directory, which must exist before LINEJS opens it (ENOENT otherwise).
    await this.options.state.ensureDir();
    void this.#runQr(abort);
    return this.getLogin();
  }

  async #runQr(abort: AbortController): Promise<void> {
    const startedAt = this.#login.startedAt;
    const current = () => this.#loginAbort === abort && !abort.signal.aborted;
    const hooks = this.#hooks(current);
    let session: LineSession;
    try {
      session = await this.options.connector.loginWithQr(
        {
          ...hooks,
          onQrUrl: (url) => {
            if (!current()) return;
            this.#login = { state: "qr", qrUrl: url, startedAt };
            log.info("line.login", { "login.state": "qr" });
          },
          onPin: (pin) => {
            if (!current()) return;
            this.#login = { state: "pin", pin, startedAt };
            log.info("line.login", { "login.state": "pin" });
          },
        },
        abort.signal,
      );
    } catch (err) {
      if (!current()) return;
      const failure = err instanceof LoginError ? err.failure : "internal";
      const code: LoginErrorCode = failure;
      this.options.logins?.add(1, { outcome: failure });
      this.#login = { state: "failed", error: code, startedAt };
      this.#loginAbort = undefined;
      log.warn("line.login", {
        "login.state": "failed",
        "error.type":
          err instanceof LoginError ? err.causeType : errorType(err),
      });
      this.#setHealth("needs_login");
      return;
    }
    if (!current()) {
      session.close();
      return;
    }
    this.#loginAbort = undefined;
    this.options.logins?.add(1, { outcome: "ok" });
    this.#login = { state: "logged_in", startedAt };
    log.info("line.login", { "login.state": "logged_in" });
    await this.#tokenWrites;
    await this.#begin(session);
  }

  cancelLogin(): LoginStatus {
    const abort = this.#loginAbort;
    if (abort && IN_PROGRESS.has(this.#login.state)) {
      abort.abort();
      this.#loginAbort = undefined;
      this.options.logins?.add(1, { outcome: "cancelled" });
      this.#login = {
        state: "failed",
        error: "cancelled",
        startedAt: this.#login.startedAt,
      };
      log.info("line.login", { "login.state": "failed", outcome: "cancelled" });
      this.#setHealth(this.#active ? "listening" : "needs_login");
    }
    return this.getLogin();
  }

  /** On SIGTERM. */
  async stop(): Promise<void> {
    this.#stopping = true;
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#loginAbort?.abort();
    await this.#stopActive();
    await this.#tokenWrites;
    this.#setHealth("stopped");
  }
}
