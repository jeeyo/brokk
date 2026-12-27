// brokk-prometheus put together, with its outside parts passed in: the
// Prometheus client and the fetch for forecast sources. main.ts passes the
// real ones; tests pass fakes.
//
// One process serves every instance in the file. Since Phase 11 the
// interface's routes carry no integration name, so each instance's routes
// are served under its own prefix (instancePath: /i/<name>/v1/…), and
// brokk-core's client for that instance is given the prefix in its base
// address. The client and the interface are unchanged.
//
// Login is "none": Prometheus in the cluster has no sign-in. The account in
// a path is accepted and ignored: every user gets the same readings.
import {
  createIntegrationServer,
  instancePath,
  prometheusDeclaration,
  type FetchLike,
  type HealthState,
  type IntegrationHealth,
  type IntegrationServer,
  type PrometheusInstance,
} from "@brokk/integration-api";
import { createReads } from "./reads.js";
import type { PrometheusClient } from "./promql.js";

/** How often Prometheus's readiness is checked while nothing else calls it. */
export const READY_CHECK_MS = 60_000;

export interface PrometheusAppDeps {
  instances: readonly PrometheusInstance[];
  apiToken: string;
  prometheus: PrometheusClient;
  fetch: FetchLike;
  timeoutMs: number;
  now?: () => Date;
}

export interface PrometheusApp {
  /** Answers one request (any instance, or /healthz). */
  handle(request: Request): Promise<Response>;
  /** The per-instance servers, by name (for tests). */
  servers: ReadonlyMap<string, IntegrationServer>;
  /** Records whether the last exchange with Prometheus worked. */
  exchanged(ok: boolean): void;
  /** Checks readiness now, then every READY_CHECK_MS. */
  start(): Promise<void>;
  stop(): void;
}

function notFound(): Response {
  return new Response(JSON.stringify({ error: "not_found" }), {
    status: 404,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function createPrometheusApp(deps: PrometheusAppDeps): PrometheusApp {
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  let state: HealthState = "connecting";
  let lastExchangeAt: string | null = null;
  let timer: NodeJS.Timeout | undefined;

  function exchanged(ok: boolean): void {
    state = ok ? "listening" : "connecting";
    if (ok) lastExchangeAt = now().toISOString();
  }

  const health = (): IntegrationHealth => ({
    state,
    lastExchangeAt,
    blockedWrites: 0,
    startedAt,
  });

  const servers = new Map<string, IntegrationServer>();
  for (const instance of deps.instances) {
    servers.set(
      instance.name,
      createIntegrationServer({
        declaration: prometheusDeclaration(instance),
        token: deps.apiToken,
        health,
        accountHealth: health,
        reads: createReads(instance, {
          prometheus: deps.prometheus,
          fetch: deps.fetch,
          timeoutMs: deps.timeoutMs,
          now,
        }),
      }),
    );
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      return request.method === "GET"
        ? new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
          })
        : notFound();
    }
    const m = /^\/i\/([a-z_]+)(\/.*)$/.exec(url.pathname);
    const server = m ? servers.get(m[1] as string) : undefined;
    if (!m || !server || !url.pathname.startsWith(instancePath(m[1] ?? "")))
      return notFound();
    url.pathname = m[2] as string;
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    return server.handle(
      new Request(url, {
        method: request.method,
        headers: request.headers,
        ...(hasBody ? { body: await request.arrayBuffer() } : {}),
      }),
    );
  }

  async function check(): Promise<void> {
    exchanged(await deps.prometheus.ready());
  }

  return {
    handle,
    servers,
    exchanged,
    async start() {
      await check();
      timer = setInterval(() => void check(), READY_CHECK_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
  };
}
