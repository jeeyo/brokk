// brokk-harness's process: `node apps/harness/dist/start.js`.
//
// Exit codes: 78 the start-up check failed; 64 a setting is missing or
// invalid; OpenCode's own code when OpenCode exits; 1 anything else.
import process from "node:process";
import { installCrashHandlers } from "@brokk/telemetry";
import { StartCheckError } from "./check.js";
import { ConfigError, loadConfig } from "./config.js";
import {
  CONFIG_EXIT_CODE,
  START_CHECK_EXIT_CODE,
  startHarness,
  type StartOptions,
} from "./harness.js";
import { log as defaultLog } from "./log.js";

/**
 * Starts the harness and resolves with the process's exit code once it
 * should stop: at start for a failed check or bad setting, or when
 * OpenCode exits, or on SIGTERM.
 */
export async function run(
  env: NodeJS.ProcessEnv,
  options: StartOptions & { signal?: AbortSignal } = {},
): Promise<number> {
  const log = options.log ?? defaultLog;
  let config;
  try {
    config = loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) {
      log("error", "harness.config_invalid", { "error.type": e.setting });
      return CONFIG_EXIT_CODE;
    }
    throw e;
  }
  let harness;
  try {
    harness = await startHarness(config, options);
  } catch (e) {
    if (e instanceof StartCheckError) return START_CHECK_EXIT_CODE;
    log("error", "harness.start_failed", {
      "error.type": e instanceof Error ? e.name : "unknown",
    });
    return 1;
  }
  const stop = new Promise<number>((resolve) => {
    options.signal?.addEventListener("abort", () => resolve(0), {
      once: true,
    });
  });
  const code = await Promise.race([harness.exited, stop]);
  await harness.close();
  return code;
}

if (import.meta.main) {
  // Phase 8: an uncaught error prints only its type (see @brokk/telemetry).
  installCrashHandlers({ serviceName: "brokk-harness" });
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  run(process.env, { signal: controller.signal }).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
