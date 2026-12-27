// brokk-harness logs to standard output only (Alloy collects pod output) and
// exports nothing. Fields go through the same allowed-field filter as every
// other brokk process, so no text, path or token can be logged.
import process from "node:process";
import { filterFields, safeEventName, type Fields } from "@brokk/telemetry";

export type Level = "info" | "warn" | "error";

export interface HarnessLog {
  (level: Level, event: string, fields?: Fields): void;
}

/** Writes one JSON line per event to `write` (standard output by default). */
export function createLog(
  write: (line: string) => void = (line) => process.stdout.write(line),
): HarnessLog {
  return (level, event, fields) => {
    write(
      `${JSON.stringify({
        time: new Date().toISOString(),
        level,
        service: "brokk-harness",
        event: safeEventName(event),
        ...filterFields(fields ?? {}),
      })}\n`,
    );
  };
}

export const log: HarnessLog = createLog();
