// brokk-decision: passes brokk-core's questions to a decision model at any
// provider of the SystemOne API (Phase 13 addendum). It keeps no state.
//
// Settings: settings.ts. A missing required setting stops the process at
// start, naming it.

import { createServer } from "node:http";
import { toNodeListener } from "@brokk/integration-api";
import {
  getLogger,
  installCrashHandlers,
  setupTelemetry,
  tracedFetch,
  withIncomingTrace,
} from "@brokk/telemetry";
import { createDecisionApp } from "./app.js";
import { createDecisionInstruments } from "./instruments.js";
import { SettingsError, loadSettings, type Settings } from "./settings.js";

installCrashHandlers({ serviceName: "brokk-decision" });

function readSettings(): Settings {
  try {
    return loadSettings(process.env);
  } catch (err) {
    // The message names the setting, never its value.
    if (!(err instanceof SettingsError)) throw err;
    process.stderr.write(`brokk-decision: ${err.message}\n`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const settings = readSettings();
  const telemetry = setupTelemetry({
    serviceName: "brokk-decision",
    ...(settings.otlpEndpoint ? { endpoint: settings.otlpEndpoint } : {}),
  });
  const log = getLogger("main");

  const listener = toNodeListener(
    createDecisionApp({
      ...settings,
      fetch: tracedFetch,
      instruments: createDecisionInstruments(),
    }),
  );
  const http = createServer((req, res) =>
    withIncomingTrace(req.headers, () => listener(req, res)),
  );
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(settings.port, () => {
      http.off("error", reject);
      resolve();
    });
  });
  log.info("decision.started");

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info("decision.stopping");
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err: unknown) => {
  const type = err instanceof Error ? err.name : "unknown";
  process.stderr.write(`brokk-decision: failed to start (${type})\n`);
  process.exit(1);
});
