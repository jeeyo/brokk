// Which integrations exist in this brokk-core, their capabilities and state.
//
// An integration is known when its feature is switched on (BROKK_FEATURES).
// For each, the registry holds:
//   - the client for its process (createIntegrationClient),
//   - the declaration it is expected to serve (for LINE, LINE_DECLARATION),
//   - the reads brokk-core answers itself from the events table.
//
// It reads the integration's declaration at start and every five minutes.
// On a mismatch it logs `integration.declaration_mismatch` and treats the
// integration as unavailable for reads until a later check matches.
//
// Connection state comes from heartbeat rows (connection.ts), never from the
// integration's own health, so it is right while the integration is down.
//
// Phase 5: with feature `caldav` on it also registers the calendar server
// (brokk-caldav). It is not an event source: its connection is "none", and
// its service state is the last answer of a health read made every
// BROKK_CALDAV_HEALTH_POLL_SECONDS. The proposal code reaches it through
// `caldavAccess(account)`.
//
// Phase 12: with feature `prometheus` on it also registers one entry per
// Prometheus instance (prometheus.ts), each served by brokk-prometheus under
// its own prefix. Not event sources: their connection is "none".
//
// Phase 11 step 4: each integration holds one sign-in per brokk user, an
// account (the user's id). Every read, action, login and service state is
// for one account; the declaration check and the process's own health are
// not. The account always comes from the session or from the run's bot,
// never from a bot's input.

import {
  CALDAV_DECLARATION,
  CALDAV_INTEGRATION,
  FRESHRSS_DECLARATION,
  FRESHRSS_INTEGRATION,
  IntegrationError,
  LINE_DECLARATION,
  LINE_INTEGRATION,
  SEND_MESSAGE,
  createIntegrationClient,
  type BinaryReadResult,
  type ActionResponse,
  type CapabilityDeclaration,
  type FetchLike,
  type AccountClient,
  type HealthState,
  type IntegrationClient,
  type LineMention,
  type LoginCredentials,
  type LoginKind,
  type LoginStatus,
  type ReadDescription,
} from "@brokk/integration-api";
import { errorType, getLogger } from "@brokk/telemetry";
import { now } from "../clock.js";
import { caldavConfig, type CaldavConfig, type Config } from "../config.js";
import type {
  CoreInstruments,
  IntegrationConnectionSample,
} from "../observe/instruments.js";
import {
  currentState,
  disconnectedPeriods,
  stateAt,
  type DisconnectedPeriod,
  type HeartbeatReader,
} from "./connection.js";
import { FRESHRSS_CORE_READS } from "./freshrss-queries.js";
import { prometheusEntries } from "./prometheus.js";
import { LINE_CORE_READS } from "./line-queries.js";

export const DECLARATION_CHECK_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export type DeclarationState = "unknown" | "matches" | "mismatch";
export type ServiceState = HealthState | "unreachable";

export interface RegisteredIntegration {
  name: string;
  /** What the integration's own process must declare. */
  expected: CapabilityDeclaration;
  /** Reads brokk-core answers from the events table. */
  coreReads: readonly ReadDescription[];
  client: IntegrationClient;
  /** Phase 5: the calendar settings, on the `caldav` entry only. */
  caldav?: CaldavConfig;
}

/** True for an integration that writes events (and heartbeats). */
export function isEventSource(e: RegisteredIntegration): boolean {
  return e.expected.capabilities.includes("events");
}

/**
 * The calendar server as the proposal code sees it, for one account: reads
 * and actions through the registry (counted, and refused while the
 * declaration does not match), the calendar settings, and the last health
 * answer of the process.
 */
export interface CaldavAccess {
  read<T = unknown>(name: string, input: Record<string, unknown>): Promise<T>;
  action(
    name: string,
    proposalId: string,
    fields: Record<string, unknown>,
  ): Promise<ActionResponse>;
  settings: CaldavConfig;
  /** From the last health read: true when listening, false otherwise, undefined before the first. */
  reachable(): boolean | undefined;
}

/** Phase 11: the calendar server for one account. */
export type CaldavProvider = (account: string) => CaldavAccess;

let currentCaldav: CaldavProvider | undefined;

/** Phase 10: a JSON read an integration answers itself, through the registry, for one account. */
export type IntegrationReader = <T = unknown>(
  integration: string,
  account: string,
  name: string,
  input: Record<string, unknown>,
) => Promise<T>;

let currentReader: IntegrationReader | undefined;

/** The registry's reads of this process, or undefined before one is built. */
export function integrationReader(): IntegrationReader | undefined {
  return currentReader;
}

/** For tests. */
export function setIntegrationReader(r: IntegrationReader | undefined): void {
  currentReader = r;
}

/** Sends an approved LINE message from one account; the proposal id is the repeat key. */
export type LineSender = (
  account: string,
  proposalId: string,
  chatId: string,
  text: string,
  /** Without end-to-end encryption, if the chat takes no other. */
  allowPlain: boolean,
  mentions: readonly LineMention[],
) => Promise<ActionResponse>;

let currentLineSender: LineSender | undefined;

/** Undefined when `line` is off. */
export function lineSender(): LineSender | undefined {
  return currentLineSender;
}

/** The calendar server for `account`, or undefined when `caldav` is off. */
export function caldavAccess(account: string): CaldavAccess | undefined {
  return currentCaldav?.(account);
}

/** Whether the calendar server's process answered its last health read (for the gauge). */
let caldavProcessReachable: () => boolean | undefined = () => undefined;
export function caldavReachable(): boolean | undefined {
  return caldavProcessReachable();
}

/**
 * For tests, and for a registry built with `caldav`. A single CaldavAccess
 * (a test double) serves every account.
 */
export function setCaldavAccess(
  access: CaldavAccess | CaldavProvider | undefined,
): void {
  currentCaldav =
    access === undefined
      ? undefined
      : typeof access === "function"
        ? access
        : () => access;
  caldavProcessReachable =
    access === undefined || typeof access === "function"
      ? caldavProcessReachable
      : () => access.reachable();
}

/** One entry of GET /api/integrations. */
export interface IntegrationStatusView {
  name: string;
  /** From the declaration: shown to the owner. */
  title: string;
  description: string;
  capabilities: string[];
  /** "none" for an integration that is not an event source (the calendar server). */
  connection: "connected" | "disconnected" | "never_connected" | "none";
  disconnectedSince: string | null;
  lastHeartbeatAt: string | null;
  service: ServiceState;
  periods: { from: string; to: string; ongoing: boolean }[];
  /** Phase 5, not an event source: when its health was last read. */
  lastCheckAt?: string | null;
  /** How the owner signs in: a QR code (LINE), a user name and password, or not at all. */
  login: LoginKind;
  /** "skill": runs in a bot's sandbox (skills/catalog.ts); else a service. */
  kind?: "service" | "skill";
  /** A bot may hold it only with the shell. */
  requiresSandbox?: boolean;
}

/** Order-insensitive comparison of two declarations. */
export function sameDeclaration(
  a: CapabilityDeclaration,
  b: CapabilityDeclaration,
): boolean {
  const norm = (d: CapabilityDeclaration) =>
    JSON.stringify(
      sortKeys({
        ...d,
        // Words for the owner, not the interface: a change in them alone is
        // not a mismatch.
        title: "",
        description: "",
        // Hints for watches, which brokk-core takes from its own copy.
        watch: undefined,
        capabilities: [...d.capabilities].sort(),
        reads: d.reads
          .map((r) => ({ ...r, watch: undefined }))
          .sort((x, y) => x.name.localeCompare(y.name)),
        actions: [...d.actions].sort((x, y) => x.name.localeCompare(y.name)),
      }),
    );
  return norm(a) === norm(b);
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

export interface RegistryOptions {
  integrations: readonly RegisteredIntegration[];
  heartbeats: HeartbeatReader;
  instruments?: CoreInstruments;
}

export class Registry {
  private readonly entries: ReadonlyMap<string, RegisteredIntegration>;
  private readonly declarations = new Map<string, DeclarationState>();
  private readonly heartbeats: HeartbeatReader;
  private readonly instruments: CoreInstruments | undefined;
  private readonly log = getLogger("integrations");
  private timer: NodeJS.Timeout | undefined;
  private healthTimer: NodeJS.Timeout | undefined;
  /** Last health answer of each integration that is not an event source (its process). */
  private readonly health = new Map<
    string,
    { state: ServiceState; at: Date }
  >();
  /** Last health answer per account (key `<integration> <account>`), not an event source. */
  private readonly accountHealth = new Map<
    string,
    { state: ServiceState; at: Date }
  >();

  constructor(options: RegistryOptions) {
    this.entries = new Map(options.integrations.map((i) => [i.name, i]));
    for (const name of this.entries.keys())
      this.declarations.set(name, "unknown");
    this.heartbeats = options.heartbeats;
    this.instruments = options.instruments;
    currentReader = (integration, account, name, input) =>
      this.read(integration, account, name, input);
    currentLineSender = this.entries.has(LINE_INTEGRATION)
      ? (account, proposalId, chatId, text, allowPlain, mentions) =>
          this.action(LINE_INTEGRATION, account, SEND_MESSAGE, proposalId, {
            chatId,
            text,
            allowPlain,
            ...(mentions.length > 0
              ? { mentions: JSON.stringify(mentions) }
              : {}),
          })
      : undefined;
    const caldav = this.entries.get(CALDAV_INTEGRATION);
    if (caldav?.caldav) {
      const settings = caldav.caldav;
      const reachable = () => {
        const h = this.health.get(CALDAV_INTEGRATION);
        return h === undefined ? undefined : h.state === "listening";
      };
      setCaldavAccess((account) => ({
        read: (name, input) =>
          this.read(CALDAV_INTEGRATION, account, name, input),
        action: (name, proposalId, fields) =>
          this.action(CALDAV_INTEGRATION, account, name, proposalId, fields),
        settings,
        reachable,
      }));
      caldavProcessReachable = reachable;
    }
  }

  /** The cache time of a per-account health answer: the poll interval. */
  private healthTtlMs(): number {
    return (
      (this.entries.get(CALDAV_INTEGRATION)?.caldav?.healthPollSeconds ?? 30) *
      1000
    );
  }

  /** Integrations that are not event sources (their health is polled). */
  private polled(): RegisteredIntegration[] {
    return [...this.entries.values()].filter((e) => !isEventSource(e));
  }

  /**
   * Reads the process health of every integration that is not an event
   * source, once. The per-account answers are forgotten, so the next
   * Integrations page reads each account again.
   */
  async pollHealth(): Promise<void> {
    this.accountHealth.clear();
    await Promise.all(
      this.polled().map(async (e) => {
        let state: ServiceState;
        try {
          state = (await this.timed(e.name, "health", () => e.client.health()))
            .state;
        } catch {
          state = "unreachable";
        }
        const before = this.health.get(e.name)?.state;
        this.health.set(e.name, { state, at: now() });
        if (before !== undefined && before !== state) {
          this.log.info("integration.service_changed", {
            integration: e.name,
            "service.state": state,
          });
        }
      }),
    );
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  get(name: string): RegisteredIntegration | undefined {
    return this.entries.get(name);
  }

  declarationState(name: string): DeclarationState | undefined {
    return this.declarations.get(name);
  }

  /**
   * Reads every declaration now, then every five minutes; and the health of
   * every integration that is not an event source now, then every
   * BROKK_CALDAV_HEALTH_POLL_SECONDS.
   */
  start(): void {
    void this.checkDeclarations();
    this.timer = setInterval(
      () => void this.checkDeclarations(),
      DECLARATION_CHECK_MS,
    );
    this.timer.unref();
    if (this.polled().length > 0) {
      const seconds =
        this.entries.get(CALDAV_INTEGRATION)?.caldav?.healthPollSeconds ?? 30;
      void this.pollHealth();
      this.healthTimer = setInterval(
        () => void this.pollHealth(),
        seconds * 1000,
      );
      this.healthTimer.unref();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.timer = undefined;
    this.healthTimer = undefined;
  }

  /** Compares each integration's declaration with the registry's copy. */
  async checkDeclarations(): Promise<void> {
    await Promise.all(
      [...this.entries.values()].map(async (entry) => {
        try {
          const declared = await this.timed(entry.name, "capabilities", () =>
            entry.client.capabilities(),
          );
          if (sameDeclaration(declared, entry.expected)) {
            this.declarations.set(entry.name, "matches");
          } else {
            this.declarations.set(entry.name, "mismatch");
            this.log.warn("integration.declaration_mismatch", {
              integration: entry.name,
            });
          }
        } catch (err) {
          // Not reachable: the last known answer stands.
          this.log.info("integration.declaration_unread", {
            integration: entry.name,
            "error.type": errorType(err),
          });
        }
      }),
    );
  }

  /** Runs one call to an integration, recording its count and duration. */
  async timed<T>(
    integration: string,
    name: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const start = performance.now();
    let outcome = "ok";
    try {
      return await fn();
    } catch (err) {
      outcome = err instanceof IntegrationError ? err.code : "error";
      throw err;
    } finally {
      this.instruments?.recordIntegrationCall({
        integration,
        name,
        outcome,
        durationMs: Math.round((performance.now() - start) * 1000) / 1000,
      });
    }
  }

  private entry(name: string): RegisteredIntegration {
    const e = this.entries.get(name);
    if (!e) throw new IntegrationError("not_found");
    return e;
  }

  /** Refuses with `unavailable` until the integration's declaration matches. */
  private async matching(integration: string): Promise<RegisteredIntegration> {
    const e = this.entry(integration);
    if (this.declarations.get(integration) !== "matches")
      await this.checkDeclarations();
    if (this.declarations.get(integration) !== "matches")
      throw new IntegrationError("unavailable");
    return e;
  }

  /** A JSON read the integration answers itself. Refused while its declaration does not match. */
  async read<T = unknown>(
    integration: string,
    account: string,
    name: string,
    input: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T> {
    const e = await this.matching(integration);
    if (!e.expected.reads.some((r) => r.name === name && r.output === "json"))
      throw new IntegrationError("unknown_read");
    const c = this.forAccount(e, account);
    return this.timed(integration, name, () =>
      c.read<T>(name, input, timeoutMs),
    );
  }

  /** The client for one account; `not_found` for an account that is not a user id. */
  private forAccount(e: RegisteredIntegration, account: string): AccountClient {
    try {
      return e.client.forAccount(account);
    } catch {
      throw new IntegrationError("not_found");
    }
  }

  /** An action. Refused while the integration's declaration does not match. */
  async action(
    integration: string,
    account: string,
    name: string,
    proposalId: string,
    fields: Record<string, unknown>,
  ): Promise<ActionResponse> {
    const e = await this.matching(integration);
    if (!e.expected.actions.some((a) => a.name === name))
      throw new IntegrationError("unknown_action");
    const c = this.forAccount(e, account);
    return this.timed(integration, name, () =>
      c.action(name, proposalId, fields),
    );
  }

  /** A binary read the integration answers itself. Refused while its declaration does not match. */
  async readBinary(
    integration: string,
    account: string,
    name: string,
    input: Record<string, unknown>,
  ): Promise<BinaryReadResult> {
    const e = this.entry(integration);
    if (this.declarations.get(integration) === "unknown")
      await this.checkDeclarations();
    if (this.declarations.get(integration) !== "matches")
      throw new IntegrationError("unavailable");
    if (!e.expected.reads.some((r) => r.name === name))
      throw new IntegrationError("unknown_read");
    const c = this.forAccount(e, account);
    return this.timed(integration, name, () => c.readBinary(name, input));
  }

  /** `credentials` for a `login: "password"` integration: passed on, never kept or logged. */
  async startLogin(
    integration: string,
    account: string,
    replace: boolean,
    credentials?: LoginCredentials,
  ): Promise<LoginStatus> {
    const e = this.loginEntry(integration);
    if ((e.expected.login === "password") !== (credentials !== undefined))
      throw new IntegrationError("bad_input", "password");
    const c = this.forAccount(e, account);
    const state = await this.timed(integration, "login", () =>
      c.startLogin(replace, credentials),
    );
    this.afterLogin(e, account);
    return state;
  }

  /**
   * A sign-in or sign-out changes the account's state: forget the cached
   * answer so the Integrations page reads it again now.
   */
  private afterLogin(e: RegisteredIntegration, account: string): void {
    this.accountHealth.delete(`${e.name} ${account}`);
  }

  /** How the integration is signed in to: "none", "qr" or "password". */
  loginKind(integration: string): LoginKind | undefined {
    return this.entries.get(integration)?.expected.login;
  }

  getLogin(integration: string, account: string): Promise<LoginStatus> {
    const e = this.loginEntry(integration);
    const c = this.forAccount(e, account);
    return this.timed(integration, "login", () => c.getLogin());
  }

  /** Ends a login in progress, or signs the account out (its state is removed). */
  async cancelLogin(
    integration: string,
    account: string,
  ): Promise<LoginStatus> {
    const e = this.loginEntry(integration);
    const c = this.forAccount(e, account);
    const state = await this.timed(integration, "login", () => c.cancelLogin());
    this.afterLogin(e, account);
    return state;
  }

  /**
   * Phase 11: signs `account` out of every integration with a login, when
   * its user is deleted. A failure is logged and does not stop
   * the others (the service may be down; the user's events go anyway).
   */
  async signOutEverywhere(account: string): Promise<void> {
    await Promise.all(
      [...this.entries.values()]
        .filter((e) => e.expected.login !== "none")
        .map(async (e) => {
          try {
            // Forget, not cancel: LINE's cancel only stops a QR login in
            // progress; forget signs out and removes the account's state.
            const c = this.forAccount(e, account);
            await this.timed(e.name, "login", () => c.forget());
            this.afterLogin(e, account);
          } catch (err) {
            this.log.warn("integration.sign_out_failed", {
              integration: e.name,
              "error.type":
                err instanceof IntegrationError ? err.code : errorType(err),
            });
          }
        }),
    );
  }

  private loginEntry(integration: string): RegisteredIntegration {
    const e = this.entry(integration);
    if (e.expected.login === "none") throw new IntegrationError("not_found");
    return e;
  }

  /**
   * The account's state at the service, or "unreachable". For the
   * Integrations page only. Not an event source: cached for the poll
   * interval, so opening the page does not call the service each time.
   */
  async service(integration: string, account: string): Promise<ServiceState> {
    const e = this.entry(integration);
    const key = `${integration} ${account}`;
    if (!isEventSource(e)) {
      const cached = this.accountHealth.get(key);
      if (cached && now().getTime() - cached.at.getTime() < this.healthTtlMs())
        return cached.state;
    }
    let state: ServiceState;
    try {
      const c = this.forAccount(e, account);
      state = (await this.timed(integration, "health", () => c.health())).state;
    } catch {
      state = "unreachable";
    }
    if (!isEventSource(e)) this.accountHealth.set(key, { state, at: now() });
    return state;
  }

  /** GET /api/integrations for one account: connection from heartbeats, service from health. */
  async status(account: string): Promise<IntegrationStatusView[]> {
    return Promise.all(
      [...this.entries.values()].map(async (e) => {
        if (!isEventSource(e)) {
          const service = await this.service(e.name, account);
          return {
            name: e.name,
            title: e.expected.title,
            description: e.expected.description,
            capabilities: [...e.expected.capabilities],
            login: e.expected.login,
            connection: "none" as const,
            disconnectedSince: null,
            lastHeartbeatAt: null,
            service,
            periods: [],
            lastCheckAt:
              this.accountHealth
                .get(`${e.name} ${account}`)
                ?.at.toISOString() ?? null,
          };
        }
        const to = now();
        const from = new Date(to.getTime() - DAY_MS);
        const [state, periods, service] = await Promise.all([
          currentState(this.heartbeats, e.name, account),
          disconnectedPeriods(this.heartbeats, e.name, account, from, to),
          this.service(e.name, account),
        ]);
        return {
          name: e.name,
          title: e.expected.title,
          description: e.expected.description,
          capabilities: [...e.expected.capabilities],
          login: e.expected.login,
          connection: state.state,
          disconnectedSince:
            state.state === "disconnected" ? state.since.toISOString() : null,
          lastHeartbeatAt:
            state.state === "never_connected"
              ? null
              : state.lastHeartbeatAt.toISOString(),
          service,
          periods: periods.map((p: DisconnectedPeriod) => ({
            from: p.from.toISOString(),
            to: p.to.toISOString(),
            ongoing: p.ongoing,
          })),
        };
      }),
    );
  }

  /**
   * For the brokk.integration.* gauges: from heartbeat rows only. Phase 11:
   * no user id on the gauge; it shows the worst account among those with a
   * heartbeat in the last day (the oldest heartbeat, and connected only when
   * every one of them is), so one user's disconnection still shows.
   */
  async connectionSamples(): Promise<IntegrationConnectionSample[]> {
    const at = now();
    const since = at.getTime() - DAY_MS;
    return Promise.all(
      [...this.entries.values()].filter(isEventSource).map(async ({ name }) => {
        const latest = [
          ...(await this.heartbeats.latestPerAccount(name, at)).values(),
        ].filter((d) => d.getTime() >= since);
        if (latest.length === 0)
          return {
            integration: name,
            heartbeatAgeSeconds: undefined,
            connected: false,
          };
        const oldest = Math.min(...latest.map((d) => d.getTime()));
        return {
          integration: name,
          heartbeatAgeSeconds: Math.round((at.getTime() - oldest) / 1000),
          connected: latest.every((d) => stateAt(d, at).state === "connected"),
        };
      }),
    );
  }
}

/** The integrations switched on in `config`, with their clients. */
export function integrationsFromConfig(
  config: Pick<Config, "features" | "featureSettings" | "prometheusInstances">,
  fetch?: FetchLike,
): RegisteredIntegration[] {
  const out: RegisteredIntegration[] = [];
  if (config.features.has("line")) {
    out.push({
      name: LINE_INTEGRATION,
      expected: LINE_DECLARATION,
      coreReads: LINE_CORE_READS,
      client: createIntegrationClient({
        baseUrl: config.featureSettings["BROKK_LINE_URL"] ?? "",
        token: config.featureSettings["BROKK_LINE_API_TOKEN"] ?? "",
        integration: LINE_INTEGRATION,
        ...(fetch ? { fetch } : {}),
      }),
    });
  }
  if (config.features.has("freshrss")) {
    out.push({
      name: FRESHRSS_INTEGRATION,
      expected: FRESHRSS_DECLARATION,
      coreReads: FRESHRSS_CORE_READS,
      client: createIntegrationClient({
        baseUrl: config.featureSettings["BROKK_FRESHRSS_URL"] ?? "",
        token: config.featureSettings["BROKK_FRESHRSS_API_TOKEN"] ?? "",
        integration: FRESHRSS_INTEGRATION,
        ...(fetch ? { fetch } : {}),
      }),
    });
  }
  const caldav = caldavConfig(config);
  if (caldav) {
    out.push({
      name: CALDAV_INTEGRATION,
      expected: CALDAV_DECLARATION,
      coreReads: [],
      client: createIntegrationClient({
        baseUrl: caldav.url,
        token: caldav.apiToken,
        integration: CALDAV_INTEGRATION,
        ...(fetch ? { fetch } : {}),
      }),
      caldav,
    });
  }
  // Phase 12: one entry per Prometheus instance.
  out.push(...prometheusEntries(config, fetch));
  return out;
}
