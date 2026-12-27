// Follows GET /api/runs/{id}/events (server-sent events) until `done`.

import type { RunEventMap, RunEventName } from "./phase3";

export type RunEventHandlers = {
  [K in RunEventName]?: (data: RunEventMap[K]) => void;
} & {
  /** The stream broke before `done`. */
  error?: () => void;
};

const NAMES: readonly RunEventName[] = [
  "status",
  "text",
  "tool",
  "card",
  "done",
];

/** Parses one event's data; undefined when it is not a JSON object. */
export function parseEventData(
  raw: string,
): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === "object" && v !== null
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function followRun(
  runId: string,
  handlers: RunEventHandlers,
): () => void {
  const source = new EventSource(
    `/api/runs/${encodeURIComponent(runId)}/events`,
    { withCredentials: true },
  );
  let finished = false;
  for (const name of NAMES) {
    source.addEventListener(name, (e) => {
      const data = parseEventData((e as MessageEvent<string>).data);
      if (!data) return;
      if (name === "done") {
        finished = true;
        source.close();
      }
      (handlers[name] as ((d: unknown) => void) | undefined)?.(data);
    });
  }
  source.onerror = () => {
    if (finished) return;
    // The server ends the stream after `done`; any other end is a break.
    finished = true;
    source.close();
    handlers.error?.();
  };
  return () => {
    finished = true;
    source.close();
  };
}
