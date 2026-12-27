// brokk-line: reads each brokk user's LINE account through LINEJS and writes
// each message as an event with the user's account, with the insert-only
// event-source database login.
// Its only write is a text message the owner approved; it never marks a
// message as read (guard.ts).
//
// Settings: settings.ts. A missing required setting stops the process at
// start, naming it.

import {
  EVENT_SOURCE_ROLE,
  createDb,
  insertEvent,
  insertHeartbeat,
  roleUrl,
} from "@brokk/db";
import { LINE_INTEGRATION, listen } from "@brokk/integration-api";
import {
  getLogger,
  installCrashHandlers,
  setupTelemetry,
} from "@brokk/telemetry";
import { createLineApp } from "./app.js";
import { createLinejsConnector } from "./linejs.js";
import { SettingsError, loadSettings, type Settings } from "./settings.js";

// Phase 8: an uncaught error prints only its type (see @brokk/telemetry).
installCrashHandlers({ serviceName: "brokk-line" });

function readSettings(): Settings {
  try {
    return loadSettings(process.env);
  } catch (err) {
    if (err instanceof SettingsError) {
      // Telemetry is not up yet; the message names the setting, never its value.
      process.stderr.write(`brokk-line: ${err.message}\n`);
      process.exit(1);
    }
    throw err;
  }
}

async function main(): Promise<void> {
  // Every file brokk-line creates (token, LINEJS storage, sync position,
  // media) is readable by its own user only.
  process.umask(0o077);
  const settings = readSettings();
  const telemetry = setupTelemetry({
    serviceName: "brokk-line",
    ...(settings.otlpEndpoint ? { endpoint: settings.otlpEndpoint } : {}),
  });
  const log = getLogger("main");

  const dbClient = createDb(
    roleUrl(
      settings.databaseUrl,
      EVENT_SOURCE_ROLE,
      settings.eventSourcePassword,
    ),
    { applicationName: "brokk-line", max: 2 },
  );

  const exit = (code: number) => {
    void telemetry
      .shutdown()
      .catch(() => undefined)
      .finally(() => process.exit(code));
  };

  const app = createLineApp({
    settings,
    // One LINEJS client per account, with its own storage file.
    connectorFor: (_account, state) =>
      createLinejsConnector({
        device: settings.device,
        appVersion: settings.appVersion,
        storagePath: state.storagePath,
      }),
    insertEvent: (event) => insertEvent(dbClient.db, event),
    insertHeartbeat: (account) =>
      insertHeartbeat(dbClient.db, LINE_INTEGRATION, account),
    exit,
  });

  const http = await listen(app.server, { port: settings.port });
  log.info("line.started");
  await app.start();

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info("line.stopping");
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
  // Only the error's class and code: a message could carry a URL or data.
  const type = err instanceof Error ? err.name : "unknown";
  const code = (err as { code?: unknown } | null)?.code;
  process.stderr.write(
    `brokk-line: failed to start (${type}${typeof code === "string" ? ` ${code}` : ""})\n`,
  );
  process.exit(1);
});
