// Keeps error text out of standard error and the diagnostic output
// (Phase 8 addendum, "The log filter").
//
// installCrashHandlers: without it, Node prints an uncaught error's message
// and stack to standard error, which the cluster collects as a pod log; a
// database error's message can quote a value. With it, the process writes
// one `process.crashed` line holding only `error.type`, flushes telemetry
// for up to 2 seconds and exits 1.
//
// diagLogger: OpenTelemetry's own diagnostic logger, at ERROR, writing
// `telemetry.export_failed` with `error.type` instead of the message (an
// export error can quote the payload).
import process from "node:process";
import { DiagLogLevel, diag, type DiagLogger } from "@opentelemetry/api";
import { emitLog, writeLogLine } from "./logger.js";
import { errorType } from "./spans.js";
import { state } from "./state.js";

export const CRASH_FLUSH_MS = 2_000;

let installed = false;
let crashing = false;

async function crash(error: unknown): Promise<void> {
  if (crashing) return;
  crashing = true;
  try {
    emitLog(
      "error",
      "process",
      "process.crashed",
      { "error.type": errorType(error) },
      true,
    );
    const flush = state.flush;
    if (flush) {
      await Promise.race([
        flush().catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, CRASH_FLUSH_MS).unref()),
      ]);
    }
  } finally {
    process.exit(1);
  }
}

/**
 * Call first in a process's main file, before anything that can throw.
 * `serviceName` names the process on the crash line until telemetry is set up.
 */
export function installCrashHandlers(
  options: { serviceName?: string } = {},
): void {
  if (options.serviceName) state.serviceName = options.serviceName;
  if (installed) return;
  installed = true;
  process.on("uncaughtException", (error) => void crash(error));
  process.on("unhandledRejection", (reason) => void crash(reason));
}

function firstErrorType(args: unknown[]): string {
  for (const arg of args) {
    if (arg && typeof arg === "object") return errorType(arg);
  }
  return "unknown";
}

/** The diagnostic logger: errors only, and never their text. */
export const diagLogger: DiagLogger = {
  error: (_message, ...args) =>
    writeLogLine("error", "telemetry", "telemetry.export_failed", {
      "error.type": firstErrorType(args),
    }),
  warn: () => {},
  info: () => {},
  debug: () => {},
  verbose: () => {},
};

/** Sets OpenTelemetry's diagnostic logger to `diagLogger` at ERROR. */
export function installDiagLogger(): void {
  diag.setLogger(diagLogger, {
    logLevel: DiagLogLevel.ERROR,
    suppressOverrideMessage: true,
  });
}
