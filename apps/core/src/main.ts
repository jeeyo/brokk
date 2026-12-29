// brokk-core: starts telemetry, the HTTP server, and with feature `runs` the
// seed, the scheduler, the run worker and the tool server (Phase 3).
//
// Migrations and the restricted database accounts are not run here; the
// start-up step (`node packages/db/dist/migrate.js`) runs them before this
// process starts.

import { setLimitsTimeZone } from "./users/limits.js";
import { setLineTriggers, switchOffLineTriggers } from "./schedules/store.js";
import { createDb, ping } from "@brokk/db";
import {
  getLogger,
  installCrashHandlers,
  setupTelemetry,
} from "@brokk/telemetry";
import { DbSessionStore } from "./auth/session-store.js";
import { OidcLogin } from "./auth/oidc.js";
import { PasswordLogin } from "./auth/password.js";
import { Sessions } from "./auth/session.js";
import {
  readDefaultInstructions,
  seedButler,
  seedSandboxClaim,
} from "./bots/seed.js";
import {
  ConfigError,
  loadConfig,
  pushConfig,
  runsConfig,
  sandboxConfig,
  watchesConfig,
  type Config,
} from "./config.js";
import { createHarnessClient } from "./harness/client.js";
import { createToolServer } from "./harness/tool-server.js";
import { allTools } from "./tools/index.js";
import { dbGrantReader } from "./integrations/grants.js";
import { LineQueries } from "./integrations/line-queries.js";
import type { RunsContext } from "./runs/context.js";
import { createServices } from "./runs/create-services.js";
import { RunEventBus } from "./runs/events.js";
import { RunWorker } from "./runs/worker.js";
import { createScheduler } from "./schedules/scheduler.js";
import type { Services } from "./services.js";
import { setWatchAccess, type WatchAccess } from "./watches/access.js";
import { WatchChecker } from "./watches/checker.js";
import { createDecisionModel } from "./watches/decision.js";
import { createWatchInstruments } from "./observe/watch-instruments.js";
import { buildServer } from "./http/server.js";
import { dbHeartbeatReader } from "./integrations/connection.js";
import {
  InstanceNameTaken,
  registerPrometheusInstances,
  setPrometheusInstances,
} from "./integrations/prometheus.js";
import {
  Registry,
  integrationsFromConfig,
  isEventSource,
} from "./integrations/registry.js";
import { createInstruments } from "./observe/instruments.js";
import { createRetentionJob } from "./retention/job.js";
import { OffsetClock, setClock } from "./clock.js";
import { timerTick } from "./schedules/timers.js";
import { triggerTick } from "./schedules/triggers.js";
import { outputInstruments } from "./observe/output-instruments.js";
import { createPushSender, type PushSender } from "./push/send.js";
import { createPushService } from "./push/service.js";
import { countSubscriptions } from "./push/subscriptions.js";
import { createSystemPushJob } from "./push/system.js";
import { sandboxInstruments } from "./observe/sandbox-instruments.js";
import { tracedBackend, type SandboxBackend } from "./sandbox/backend.js";
import { createClaimsClient } from "./sandbox/claims.js";
import { createFakeBackend } from "./sandbox/fake-backend.js";
import { createSandboxJobs, stopIdle } from "./sandbox/idle.js";
import { SandboxManager } from "./sandbox/manager.js";
import { createKubeApi } from "./sandbox/kube.js";
import {
  acceptInvite,
  dbLoginDirectory,
  ensureFirstAdmin,
} from "./users/store.js";
import {
  loadSkills,
  registerSkills,
  setSkills,
  SKILLS_DIR_DEFAULT,
  skills,
} from "./skills/catalog.js";
import { createOpenSandboxBackend } from "./sandbox/opensandbox-backend.js";
import { createPodBackend } from "./sandbox/pod-backend.js";
import { ScreenRelay } from "./sandbox/screen-relay.js";
import { createSandboxService } from "./sandbox/service.js";
import { shellOffered } from "./sandbox/state.js";

// Phase 8: an uncaught error prints only its type (see @brokk/telemetry).
installCrashHandlers({ serviceName: "brokk-core" });

export interface Placeholder {
  start(): void;
  stop(): Promise<void>;
}

/** A LINE check-in reads everything since the last one; it may take a while. */
const LINE_CHECK_IN_TIMEOUT_MS = 90_000;

const idle: Placeholder = { start() {}, stop: async () => {} };

function readConfig(): Config {
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      // Telemetry is not up yet and the logger allows no free text, so the
      // message naming the setting goes straight to stderr.
      process.stderr.write(`brokk-core: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

async function main(): Promise<void> {
  const config = readConfig();
  // Browser tests only: an offset clock moved by POST /api/test/clock.
  const testClock = config.testClock ? new OffsetClock() : undefined;
  if (testClock) setClock(testClock);
  setLineTriggers(config.lineTriggers);
  // Step 3: the daily run limit resets at the platform's midnight.
  setLimitsTimeZone(config.timeZone);
  const telemetry = setupTelemetry({
    serviceName: "brokk-core",
    ...(config.otlpEndpoint ? { endpoint: config.otlpEndpoint } : {}),
  });
  const log = getLogger("main");
  if (testClock) log.warn("core.test_clock_on");

  const dbClient = createDb(config.databaseUrl, {
    applicationName: "brokk-core",
  });
  // The instruments read the registry's connection samples, and the
  // registry records its calls on the instruments.
  const holder: { registry?: Registry } = {};
  const runs = runsConfig(config);
  const sql = dbClient.sql;
  const instruments = createInstruments({
    poolInUse: () => dbClient.poolInUse(),
    integrationConnections: async () =>
      (await holder.registry?.connectionSamples()) ?? [],
    ...(runs
      ? {
          runGauges: async () => ({
            queue: (
              await sql<{ origin: string; n: number }[]>`
                select origin, count(*)::int as n from runs where status = 'queued' group by origin`
            ).map((r) => ({ origin: r.origin, count: r.n })),
            paused: (
              await sql<{ kind: string; n: number }[]>`
                select 'timer' as kind, count(*)::int as n from timers where paused_at is not null
                union all
                select 'trigger', count(*)::int from triggers where paused_at is not null
                union all
                select 'watch', count(*)::int from watches where paused_at is not null`
            ).map((r) => ({ kind: r.kind, count: r.n })),
            requests: (
              await sql<{ kind: string; state: string; n: number }[]>`
                select kind, state, count(*)::int as n from requests group by kind, state`
            ).map((r) => ({ kind: r.kind, state: r.state, count: r.n })),
          }),
        }
      : {}),
  });
  // Phase 12: each Prometheus instance is a row of `integrations`.
  if (config.prometheusInstances) {
    await registerPrometheusInstances(sql, config.prometheusInstances);
    setPrometheusInstances(config.prometheusInstances);
    log.info("prometheus.instances_loaded", {
      count: config.prometheusInstances.length,
    });
  }
  const registry = new Registry({
    integrations: integrationsFromConfig(config),
    heartbeats: dbHeartbeatReader(dbClient.sql),
    instruments,
  });
  holder.registry = registry;
  const sessions = new Sessions(
    config.sessionKey,
    new DbSessionStore(dbClient.db),
  );
  const onLoginOutcome = (outcome: string) =>
    outcome === "owner"
      ? log.info("auth.login", { outcome })
      : log.warn("auth.login", { outcome });
  // Phase 11: the first admin is the deployment's owner; every login,
  // theirs included, is a row of user_logins.
  await ensureFirstAdmin(sql, {
    password: config.password,
    oidcSubject: config.oidc ? config.ownerSubject : undefined,
    displayName: config.ownerName,
  });
  // LINE is read on check-ins only: its triggers would never run on time.
  const offTriggers = await switchOffLineTriggers(sql);
  if (offTriggers > 0)
    log.info("core.line_triggers_off", { count: offTriggers });
  const directory = dbLoginDirectory(sql);
  // BROKK_LOGIN: the login service (oidc) or a username and password.
  const login = config.oidc
    ? new OidcLogin({
        config: { ...config, oidc: config.oidc },
        sessions,
        directory,
        acceptInvite: (token, subject, name) =>
          acceptInvite(sql, token, {
            username:
              name
                .toLowerCase()
                .replace(/[^a-z0-9._-]+/g, "-")
                .slice(0, 32) || "user",
            displayName: name || "User",
            oidcSubject: subject,
          }),
        onOutcome: onLoginOutcome,
      })
    : new PasswordLogin({
        config: {
          password: config.password as NonNullable<typeof config.password>,
          ownerSubject: config.ownerSubject,
        },
        sessions,
        directory,
        onOutcome: onLoginOutcome,
      });

  // Phase 6: Web Push (feature `push`).
  const push = pushConfig(config);
  let pushSender: PushSender | undefined;
  let systemPushes: Placeholder = idle;
  if (push) {
    pushSender = createPushSender({ sql, config: push });
    outputInstruments().countSubscriptionsWith(() => countSubscriptions(sql));
    systemPushes = createSystemPushJob({
      sql,
      heartbeats: dbHeartbeatReader(sql),
      eventSources: () =>
        registry.names().filter((n) => {
          const e = registry.get(n);
          return e !== undefined && isEventSource(e);
        }),
      sender: pushSender,
      disconnectMinutes: push.disconnectMinutes,
    });
  }

  // Phase 3: runs, tools, schedules and requests (feature `runs`).
  let services: Services | undefined;
  let scheduler: Placeholder = idle;
  let runWorker: Placeholder = idle;
  let toolServerClose: (() => Promise<void>) | undefined;
  let sandboxJobs: Placeholder = idle;
  let relay: ScreenRelay | undefined;
  // What POST /api/test/clock runs once before answering.
  let testTick: () => Promise<void> = async () => {};
  if (runs) {
    // Phase 7: sandboxes (feature `sandbox`).
    const sandbox = sandboxConfig(config);
    // Skills run commands in a bot's sandbox: offered only where bots can.
    if (shellOffered(sandbox)) {
      const list = await loadSkills(
        process.env["BROKK_SKILLS_DIR"] ?? SKILLS_DIR_DEFAULT,
      );
      // Phase 12: a skill and a Prometheus instance cannot share a name.
      for (const s of list)
        if (config.prometheusInstances?.some((i) => i.name === s.name))
          throw new InstanceNameTaken(s.name);
      await registerSkills(sql, list);
      setSkills(list);
      log.info("skills.loaded", { count: list.length });
    }
    const holderPoke: { poke?: () => void } = {};
    const bus = new RunEventBus();
    let manager: SandboxManager | undefined;
    if (sandbox) {
      const si = sandboxInstruments();
      const inner: SandboxBackend =
        sandbox.backend === "fake"
          ? createFakeBackend({ url: sandbox.fakeUrl ?? "" })
          : sandbox.backend === "pod"
            ? createPodBackend({
                kube: createKubeApi({ url: sandbox.kubeUrl }),
                namespace: sandbox.namespace,
                labelPrefix: sandbox.labelPrefix,
                runtimeClass: sandbox.runtimeClass,
                node: sandbox.node,
                browserImage: sandbox.browserImage,
              })
            : createOpenSandboxBackend({
                url: sandbox.opensandboxUrl ?? "",
                apiKey: sandbox.opensandboxApiKey ?? "",
              });
      manager = new SandboxManager({
        sql,
        config: sandbox,
        backend: tracedBackend(inner, (op, outcome, ms) =>
          si.backendCall(op, outcome, ms),
        ),
        claims: createClaimsClient({
          namespace: sandbox.namespace,
          storageClass: sandbox.storageClass,
          size: sandbox.volumeSize,
          labelPrefix: sandbox.labelPrefix,
          url: sandbox.claimsUrl,
        }),
        instruments: si,
        bus,
        pauseAfterFailures: runs.pauseAfterFailures,
        timeZone: runs.timeZone,
        timerSpreadSeconds: runs.timerSpreadSeconds,
        poke: () => holderPoke.poke?.(),
      });
      relay = new ScreenRelay(manager);
      const r = relay;
      si.readGaugesWith({
        running: () => (manager as SandboxManager).runningCounts(),
        waitingRuns: () => (manager as SandboxManager).waitingRuns(),
        viewsOpen: () => r.openCount(),
      });
      // Before the queue starts: the VNC passwords and the relay's state
      // were lost with the last process.
      await manager.recover();
      sandboxJobs = createSandboxJobs(manager);
    }
    const grants = dbGrantReader(sql);
    const ctx: RunsContext = {
      sql,
      config: runs,
      heartbeats: dbHeartbeatReader(sql),
      grants,
      line: registry.get("line")
        ? new LineQueries({
            sql,
            grants,
            fetchImage: (account, mediaRef) =>
              registry.readBinary("line", account, "fetch_image", {
                mediaRef,
              }),
            checkIn: (account) =>
              registry.read(
                "line",
                account,
                "check_in",
                {},
                LINE_CHECK_IN_TIMEOUT_MS,
              ),
          })
        : undefined,
      integrations: () => [...registry.names(), ...skills().map((s) => s.name)],
      instruments,
      bus,
      push: pushSender,
      sandbox: manager,
    };
    const toolServer = createToolServer(ctx);
    instruments.knownTools(allTools(ctx).map((t) => t.name));
    const worker = new RunWorker({
      ...ctx,
      harness: createHarnessClient({
        baseUrl: runs.harnessUrl,
        password: runs.harnessPassword,
        workspaceUrl: runs.workspaceUrl,
        workspaceToken: runs.workspaceToken,
        toolServerUrl: runs.toolServerUrl,
      }),
      toolServer,
    });
    runWorker = worker;
    holderPoke.poke = () => worker.poke();
    // Phase 13: watches (feature `watches`).
    const watching = watchesConfig(config);
    let checker: WatchChecker | undefined;
    if (watching) {
      const access: WatchAccess = {
        names: () => registry.names(),
        declaration: (name) => registry.get(name)?.expected,
        read: (name, account, read, input, timeoutMs) =>
          registry.read(name, account, read, input, timeoutMs),
      };
      setWatchAccess(access);
      checker = new WatchChecker({
        sql,
        access,
        model: createDecisionModel(watching),
        instruments: createWatchInstruments(),
        timeZone: config.timeZone,
        ownerName: config.ownerName,
        itemsPerCheck: watching.itemsPerCheck,
      });
    }
    scheduler = createScheduler(ctx, () => worker.poke(), checker);
    testTick = async () => {
      const timers = await timerTick(ctx);
      const triggers = await triggerTick(ctx);
      const watches = await checker?.tick();
      if (manager) {
        await stopIdle(manager);
        await manager.checkWaiting();
      }
      if (
        timers.queued.length > 0 ||
        triggers.queued.length > 0 ||
        (watches?.queued.length ?? 0) > 0
      )
        worker.poke();
    };
    services = createServices({
      ...ctx,
      poke: () => worker.poke(),
      ...(push && pushSender
        ? {
            pushService: createPushService({
              sql,
              config: push,
              sender: pushSender,
            }),
          }
        : {}),
      sandboxService: createSandboxService({
        sql,
        manager,
        relay,
        config: sandbox,
      }),
    });
    await seedButler(sql, await readDefaultInstructions(runs.botDefaultsDir), {
      watches: watching !== undefined,
    });
    if (manager) await seedSandboxClaim(sql, manager);
    const listening = await toolServer.listen(runs.toolServerPort);
    toolServerClose = () =>
      new Promise((resolve) => listening.close(() => resolve()));
  }

  // Phase 8: the retention job, always on.
  const retention = createRetentionJob({
    sql,
    config: config.retention,
    timeZone: config.timeZone,
    purgers: () =>
      registry.names().flatMap((name) => {
        const e = registry.get(name);
        if (!e?.expected.purge) return [];
        return [
          {
            name,
            purge: (before: string) =>
              registry.timed(name, "purge", () => e.client.purge(before)),
          },
        ];
      }),
  });

  const app = buildServer({
    publicOrigin: config.publicOrigin,
    sessions,
    login,
    checkDatabase: () => ping(dbClient),
    instruments,
    registry,
    users: {
      sql,
      publicOrigin: config.publicOrigin,
      sessionKey: config.sessionKey,
      login: config.oidc ? "oidc" : "password",
      ...(services
        ? { removeBot: (botId: string) => services.bots.remove(botId) }
        : {}),
      // Step 2: internal allowlists exist with sandboxes and an internal domain.
      internalDomain: sandboxConfig(config)?.internalDomain || undefined,
    },
    ...(services ? { services } : {}),
    ...(testClock
      ? { testClock: { clock: testClock, tick: () => testTick() } }
      : {}),
    runLinks: {
      trace: config.traceUrlTemplate,
      logs: config.logsUrlTemplate,
    },
  });

  await app.listen({ port: config.port, host: "0.0.0.0" });
  registry.start();
  scheduler.start();
  services?.proposals.start();
  runWorker.start();
  systemPushes.start();
  sandboxJobs.start();
  retention.start();
  log.info("core.started", { count: config.features.size });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info("core.stopping");
    registry.stop();
    await scheduler.stop();
    await systemPushes.stop();
    relay?.closeAll();
    await sandboxJobs.stop();
    await retention.stop();
    await services?.proposals.stop();
    await runWorker.stop();
    await toolServerClose?.();
    await app.close();
    await dbClient.close();
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err: unknown) => {
  // Only the error's class and code: a message could carry a URL or data.
  const type = err instanceof Error ? err.name : "unknown";
  const code = (err as { code?: unknown } | null)?.code;
  process.stderr.write(
    `brokk-core: failed to start (${type}${typeof code === "string" ? ` ${code}` : ""})\n`,
  );
  process.exit(1);
});
