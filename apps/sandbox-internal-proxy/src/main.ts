// brokk-sandbox-internal-proxy: opens a connection to an internal hostname for a sandbox
// only when the sandbox's token belongs to a running sandbox and the
// hostname is on the list of the bot that owns it (Phase 7 addendum, "The
// internal proxy"). Reads one view through the brokk_home_proxy account.

import postgres from "postgres";
import {
  getLogger,
  installCrashHandlers,
  setupTelemetry,
} from "@brokk/telemetry";
import { dbLookup } from "./access.js";
import {
  EXIT_CONFIG,
  SettingsError,
  loadSettings,
  type Settings,
} from "./config.js";
import { createProxyInstruments } from "./instruments.js";
import { createInternalProxy } from "./proxy.js";

// Phase 8: an uncaught error prints only its type (see @brokk/telemetry).
installCrashHandlers({ serviceName: "brokk-sandbox-internal-proxy" });

function readSettings(): Settings {
  try {
    return loadSettings(process.env);
  } catch (err) {
    if (err instanceof SettingsError) {
      // The message names the setting, never its value.
      process.stderr.write(`brokk-sandbox-internal-proxy: ${err.message}\n`);
      process.exit(EXIT_CONFIG);
    }
    throw err;
  }
}

async function main(): Promise<void> {
  const settings = readSettings();
  const telemetry = setupTelemetry({
    serviceName: "brokk-sandbox-internal-proxy",
    ...(settings.otlpEndpoint ? { endpoint: settings.otlpEndpoint } : {}),
  });
  const log = getLogger("main");
  const sql = postgres(settings.databaseUrl, {
    max: 2,
    onnotice: () => {},
    connection: { application_name: "brokk-sandbox-internal-proxy" },
  });
  const proxy = createInternalProxy({
    lookup: dbLookup(sql),
    upstream: settings.upstream,
    instruments: createProxyInstruments(),
    healthy: async () => {
      await sql`select 1`;
      return true;
    },
  });
  await new Promise<void>((resolve) =>
    proxy.server.listen(settings.port, "0.0.0.0", () => resolve()),
  );
  log.info("sandbox_internal_proxy.started", {});

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await new Promise<void>((resolve) => proxy.server.close(() => resolve()));
    await sql.end({ timeout: 5 });
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err: unknown) => {
  const type = err instanceof Error ? err.name : "unknown";
  process.stderr.write(
    `brokk-sandbox-internal-proxy: failed to start (${type})\n`,
  );
  process.exit(1);
});
