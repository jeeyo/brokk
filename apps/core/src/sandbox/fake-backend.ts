// The fake backend: brokk's backend calls over HTTP to the sandbox fake
// (`test/fakes/sandbox-fake.ts`, routes in phase-7-interfaces.md). It stands
// in at brokk's own interface because the fake cannot speak OpenSandbox's
// execd protocol.

import {
  BackendError,
  type BackendStatus,
  type ExecResult,
  type SandboxBackend,
} from "./backend.js";

export interface FakeBackendOptions {
  /** BROKK_SANDBOX_FAKE_URL */
  url: string;
  /** How often `create` asks whether the sandbox is ready. Default 100 ms. */
  pollMs?: number;
  /** Tests: the fake's handler in process instead of HTTP. */
  fetch?: (request: Request) => Promise<Response>;
}

export function createFakeBackend(opts: FakeBackendOptions): SandboxBackend {
  const base = opts.url.replace(/\/+$/, "");
  const pollMs = opts.pollMs ?? 100;

  async function call(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const send = opts.fetch
      ? (u: string, init: RequestInit) =>
          (opts.fetch as (r: Request) => Promise<Response>)(
            new Request(u, init),
          )
      : fetch;
    try {
      return await send(`${base}${path}`, {
        method,
        ...(body === undefined
          ? {}
          : {
              body: JSON.stringify(body),
              headers: { "content-type": "application/json" },
            }),
        signal: signal ?? AbortSignal.timeout(30_000),
      });
    } catch {
      throw new BackendError("unavailable");
    }
  }

  async function status(id: string): Promise<BackendStatus> {
    const res = await call("GET", `/v1/sandboxes/${encodeURIComponent(id)}`);
    if (res.status === 404) return "gone";
    if (!res.ok) throw new BackendError("unavailable");
    const b = (await res.json()) as { status?: string };
    return b.status === "ready" ? "ready" : "starting";
  }

  return {
    async create(input, signal) {
      const res = await call(
        "POST",
        "/v1/sandboxes",
        {
          botId: input.botId,
          claimName: input.claimName,
          image: input.image,
          env: input.env,
        },
        signal,
      );
      if (!res.ok) throw new BackendError("create_failed");
      const { id } = (await res.json()) as { id: string };
      const until = Date.now() + input.readyTimeoutSeconds * 1000;
      while ((await status(id)) !== "ready") {
        if (Date.now() > until || signal?.aborted)
          throw new BackendError("create_failed");
        await new Promise((r) => setTimeout(r, pollMs));
      }
      return { id };
    },
    status,
    async kill(id) {
      const res = await call(
        "DELETE",
        `/v1/sandboxes/${encodeURIComponent(id)}`,
      );
      if (!res.ok && res.status !== 404) throw new BackendError("unavailable");
    },
    async renew(id, seconds) {
      const res = await call(
        "POST",
        `/v1/sandboxes/${encodeURIComponent(id)}/renew`,
        { seconds },
      );
      if (res.status === 404) throw new BackendError("not_found");
      if (!res.ok) throw new BackendError("unavailable");
    },
    async exec(id, command, timeoutMs): Promise<ExecResult> {
      const signal = AbortSignal.timeout(timeoutMs);
      let res: Response;
      try {
        res = await call(
          "POST",
          `/v1/sandboxes/${encodeURIComponent(id)}/exec`,
          { command, timeoutMs },
          signal,
        );
      } catch (err) {
        if (signal.aborted)
          return { exitCode: null, stdout: "", stderr: "", timedOut: true };
        throw err;
      }
      if (res.status === 404) throw new BackendError("not_found");
      if (!res.ok) throw new BackendError("unavailable");
      const b = (await res.json()) as Partial<ExecResult>;
      return {
        exitCode: typeof b.exitCode === "number" ? b.exitCode : null,
        stdout: typeof b.stdout === "string" ? b.stdout : "",
        stderr: typeof b.stderr === "string" ? b.stderr : "",
        timedOut: b.timedOut === true,
      };
    },
    async screen(id) {
      const url = new URL(
        `${base}/v1/sandboxes/${encodeURIComponent(id)}/screen`,
      );
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return { url: url.toString(), headers: {} };
    },
    async listOwned() {
      const res = await call("GET", "/v1/sandboxes");
      if (!res.ok) throw new BackendError("unavailable");
      const list = (await res.json()) as { id: string; botId: string }[];
      return list.map((s) => ({ id: s.id, botId: s.botId }));
    },
  };
}
