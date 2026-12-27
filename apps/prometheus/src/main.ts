// brokk-prometheus: serves each Prometheus instance in the instance file as
// a read-only integration (Phase 12 addendum). It holds no credentials,
// keeps no state, and never writes anywhere.
//
// Settings: settings.ts. A missing required setting, or an instance file
// that fails its checks, stops the process at start, naming the problem.

import { createServer } from "node:http";
import {
  InstanceFileError,
  readInstancesFile,
  toNodeListener,
  type PrometheusInstance,
} from "@brokk/integration-api";
import {
  getLogger,
  installCrashHandlers,
  setupTelemetry,
  tracedFetch,
} from "@brokk/telemetry";
import { createPrometheusApp } from "./app.js";
import { createPrometheusClient } from "./promql.js";
import { SettingsError, loadSettings, type Settings } from "./settings.js";

installCrashHandlers({ serviceName: "brokk-prometheus" });

function stopWith(message: string): never {
  process.stderr.write(`brokk-prometheus: ${message}\n`);
  process.exit(1);
}

function readSettings(): Settings {
  try {
    return loadSettings(process.env);
  } catch (err) {
    // The message names the setting, never its value.
    if (err instanceof SettingsError) stopWith(err.message);
    throw err;
  }
}

function readInstances(path: string): PrometheusInstance[] {
  try {
    return readInstancesFile(path);
  } catch (err) {
    if (err instanceof InstanceFileError)
      stopWith(`BROKK_PROMETHEUS_INSTANCES_FILE: ${err.message}`);
    throw err;
  }
}

async function main(): Promise<void> {
  const settings = readSettings();
  const instances = readInstances(settings.instancesFile);
  const telemetry = setupTelemetry({
    serviceName: "brokk-prometheus",
    ...(settings.otlpEndpoint ? { endpoint: settings.otlpEndpoint } : {}),
  });
  const log = getLogger("main");

  // Every exchange with Prometheus updates the health the app reports.
  const holder: { app?: ReturnType<typeof createPrometheusApp> } = {};
  const prometheus = createPrometheusClient({
    baseUrl: settings.prometheusUrl,
    fetch: tracedFetch,
    timeoutMs: settings.timeoutMs,
    onExchange: (ok) => holder.app?.exchanged(ok),
  });
  const app = createPrometheusApp({
    instances,
    apiToken: settings.apiToken,
    prometheus,
    fetch: tracedFetch,
    timeoutMs: settings.timeoutMs,
  });
  holder.app = app;

  const http = createServer(toNodeListener(app.handle));
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(settings.port, () => {
      http.off("error", reject);
      resolve();
    });
  });
  await app.start();
  log.info("prometheus.started", { count: instances.length });

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    log.info("prometheus.stopping");
    app.stop();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

main().catch((err: unknown) => {
  const type = err instanceof Error ? err.name : "unknown";
  process.stderr.write(`brokk-prometheus: failed to start (${type})\n`);
  process.exit(1);
});
