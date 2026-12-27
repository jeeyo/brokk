// What the sandbox manager needs from a sandbox system (Phase 7 addendum,
// "The sandbox backend"). Two implementations: opensandbox-backend.ts (the
// OpenSandbox TypeScript client 1.2.1) and fake-backend.ts (the sandbox
// fake over HTTP). A third, the C4 controller, would plug in here.

import { getTracer, SpanKind, withSpan } from "@brokk/telemetry";

export interface SandboxCreate {
  botId: string;
  /** "bot-<bot id>". */
  claimName: string;
  /** BROKK_SANDBOX_IMAGE, pinned by digest. */
  image: string;
  /** What a sandbox is given at start; never logged. */
  env: Record<string, string>;
  cpu: string;
  memory: string;
  timeoutSeconds: number;
  readyTimeoutSeconds: number;
}

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type BackendStatus = "starting" | "ready" | "gone";

export interface SandboxBackend {
  /** Resolves when the sandbox answers commands. */
  create(input: SandboxCreate, signal?: AbortSignal): Promise<{ id: string }>;
  status(id: string): Promise<BackendStatus>;
  /** "gone" afterwards; killing a gone one is not an error. */
  kill(id: string): Promise<void>;
  renew(id: string, seconds: number): Promise<void>;
  exec(id: string, command: string, timeoutMs: number): Promise<ExecResult>;
  /** WebSocket address of the screen (port 6080) and the headers to send. */
  screen(id: string): Promise<{ url: string; headers: Record<string, string> }>;
  /** Every sandbox brokk started. */
  listOwned(): Promise<{ id: string; botId: string }[]>;
}

/** Thrown by a backend; `code` is one of these, never a message from the system. */
export class BackendError extends Error {
  readonly code: "not_found" | "unavailable" | "create_failed" | "bad_answer";
  /** The HTTP status Kubernetes answered, when it refused (logged, never shown). */
  readonly status: number | undefined;
  constructor(code: BackendError["code"], status?: number) {
    super(code);
    this.name = "BackendError";
    this.code = code;
    this.status = status;
  }
}

/** The sandbox's own helper, and how a call reaches it. */
export const HELPER = "/opt/brokk/bin/brokk-sandbox";

/** `<helper> <command> --input <base64 JSON>`: base64 keeps every argument out of shell parsing. */
export function helperCommand(
  command: "fetch" | "shell" | "put",
  input: Record<string, unknown>,
): string {
  const b64 = Buffer.from(JSON.stringify(input), "utf8").toString("base64");
  return `${HELPER} ${command} --input ${b64}`;
}

export const READY_COMMAND = `${HELPER} ready`;

/**
 * Wraps a backend so every call is an `opensandbox.call` client span with
 * `opensandbox.op` and is counted. Nothing of the call's input is recorded.
 */
export function tracedBackend(
  inner: SandboxBackend,
  record: (op: string, outcome: "ok" | "error", ms: number) => void,
): SandboxBackend {
  const wrap = <T>(op: string, fn: () => Promise<T>): Promise<T> => {
    const t0 = performance.now();
    return withSpan(
      getTracer("sandbox"),
      "opensandbox.call",
      { "opensandbox.op": op },
      fn,
      SpanKind.CLIENT,
    ).then(
      (v) => {
        record(op, "ok", Math.round(performance.now() - t0));
        return v;
      },
      (err: unknown) => {
        record(op, "error", Math.round(performance.now() - t0));
        throw err;
      },
    );
  };
  return {
    create: (input, signal) =>
      wrap("create", () => inner.create(input, signal)),
    status: (id) => wrap("status", () => inner.status(id)),
    kill: (id) => wrap("kill", () => inner.kill(id)),
    renew: (id, s) => wrap("renew", () => inner.renew(id, s)),
    exec: (id, c, t) => wrap("exec", () => inner.exec(id, c, t)),
    screen: (id) => wrap("screen", () => inner.screen(id)),
    listOwned: () => wrap("list", () => inner.listOwned()),
  };
}
