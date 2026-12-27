// brokk-caldav: reads the calendar server (Radicale) and writes brokk's own
// events and tasks there, only when brokk-core carries out a proposal the
// user approved. Each brokk user signs in on the web with their own Radicale
// account (kept in its state volume, per user) and works under that
// account's principal.
//
// Settings: config.ts. A missing required setting stops the process with
// exit code 64, naming it.
import { mkdir } from "node:fs/promises";
import { listen } from "@brokk/integration-api";
import {
  getLogger,
  installCrashHandlers,
  setupTelemetry,
} from "@brokk/telemetry";
import { createCaldavApp } from "./app.js";
import {
  EXIT_CONFIG,
  SettingsError,
  loadSettings,
  type Settings,
} from "./config.js";

// Phase 8: an uncaught error prints only its type (see @brokk/telemetry).
installCrashHandlers({ serviceName: "brokk-caldav" });

function readSettings(): Settings {
  try {
    return loadSettings(process.env);
  } catch (err) {
    if (err instanceof SettingsError) {
      // Telemetry is not up yet; the message names the setting, never its value.
      process.stderr.write(`brokk-caldav: ${err.message}\n`);
      process.exit(EXIT_CONFIG);
    }
    throw err;
  }
}

async function main(): Promise<void> {
  // The saved sign-in (login.json) is readable by this process only.
  process.umask(0o077);
  const settings = readSettings();
  const telemetry = setupTelemetry({
    serviceName: "brokk-caldav",
    ...(settings.otlpEndpoint ? { endpoint: settings.otlpEndpoint } : {}),
  });
  const log = getLogger("main");

  await mkdir(settings.stateDir, { recursive: true });
  // Signed in from the web (Integrations page); each user's account is kept
  // in the state volume, never in the environment.
  const app = createCaldavApp({ settings });
  // Makes sure each signed-in user's two collections exist before serving;
  // a failed first check leaves that user `connecting` and the loop tries again.
  await app.start();
  const http = await listen(app.server, { port: settings.port });
  log.info("caldav.started");

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info("caldav.stopping");
    app.stop();
    await new Promise<void>((resolve) => http.close(() => resolve()));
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
    `brokk-caldav: failed to start (${type}${typeof code === "string" ? ` ${code}` : ""})\n`,
  );
  process.exit(1);
});
