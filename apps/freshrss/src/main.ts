// brokk-freshrss: reads each user's FreshRSS through its Google Reader API
// and writes each new article as an event, with the insert-only
// event-source database login. It never writes to FreshRSS (greader.ts).
//
// Settings: settings.ts. A missing required setting stops the process at
// start, naming it.

import { mkdir } from "node:fs/promises";
import {
  EVENT_SOURCE_ROLE,
  createDb,
  insertEvents,
  insertHeartbeat,
  roleUrl,
} from "@brokk/db";
import { FRESHRSS_INTEGRATION, listen } from "@brokk/integration-api";
import {
  getLogger,
  installCrashHandlers,
  setupTelemetry,
} from "@brokk/telemetry";
import { createFreshrssApp } from "./app.js";
import { GreaderClient } from "./greader.js";
import { SettingsError, loadSettings, type Settings } from "./settings.js";

installCrashHandlers({ serviceName: "brokk-freshrss" });

function readSettings(): Settings {
  try {
    return loadSettings(process.env);
  } catch (err) {
    if (err instanceof SettingsError) {
      // The message names the setting, never its value.
      process.stderr.write(`brokk-freshrss: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

async function main(): Promise<void> {
  process.umask(0o077);
  const settings = readSettings();
  const telemetry = setupTelemetry({
    serviceName: "brokk-freshrss",
    ...(settings.otlpEndpoint ? { endpoint: settings.otlpEndpoint } : {}),
  });
  const log = getLogger("main");
  await mkdir(settings.stateDir, { recursive: true });

  const dbClient = createDb(
    roleUrl(
      settings.databaseUrl,
      EVENT_SOURCE_ROLE,
      settings.eventSourcePassword,
    ),
    { applicationName: "brokk-freshrss", max: 2 },
  );
  const app = createFreshrssApp({
    settings,
    // Signed in from the web (Integrations page); the credentials are kept
    // in the state volume, never in the environment.
    // One client per brokk account.
    makeClient: () => new GreaderClient({ baseUrl: settings.greaderUrl }),
    trialClient: (credentials) =>
      new GreaderClient({ baseUrl: settings.greaderUrl, credentials }),
    insertEvents: (events) => insertEvents(dbClient.db, events),
    insertHeartbeat: (account) =>
      insertHeartbeat(dbClient.db, FRESHRSS_INTEGRATION, account),
  });

  const http = await listen(app.server, { port: settings.port });
  await app.start();
  log.info("freshrss.started");

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info("freshrss.stopping");
    await app.stop();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await dbClient.close();
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err: unknown) => {
  const type = err instanceof Error ? err.name : "unknown";
  process.stderr.write(`brokk-freshrss: failed to start (${type})\n`);
  process.exit(1);
});
