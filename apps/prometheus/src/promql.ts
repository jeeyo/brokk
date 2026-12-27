// The only PromQL brokk-prometheus ever sends, and the client that sends it.
//
// Every query selects one metric named in the instance file, with exact
// label matchers taken from the file and a location from its enum, in the
// Weather dashboard's shape:
//
//   max without (instance, pod, job, service) (<metric>{<label>="<value>", …})
//
// which drops the scrape labels, so a pod restart does not make two series.
// Nothing a bot sends is placed in a query except an enum value already
// checked against the declaration.
import { IntegrationError, type FetchLike } from "@brokk/integration-api";
import { getLogger } from "@brokk/telemetry";

/** Scrape labels the dashboard drops. */
export const SCRAPE_LABELS = ["instance", "pod", "job", "service"] as const;

/** More series than this from one query means the instance file is wrong. */
export const MAX_SERIES = 20;

function escapeValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

/** `metric{a="x", b="y"}` with labels in a stable order. */
export function selector(
  metric: string,
  matchers: Readonly<Record<string, string>>,
): string {
  const parts = Object.keys(matchers)
    .sort()
    .map((k) => `${k}="${escapeValue(matchers[k] as string)}"`);
  return `${metric}{${parts.join(", ")}}`;
}

/** The dashboard's query shape for one metric and its matchers. */
export function pinned(
  metric: string,
  matchers: Readonly<Record<string, string>>,
): string {
  return `max without (${SCRAPE_LABELS.join(", ")}) (${selector(metric, matchers)})`;
}

export interface Sample {
  /** Unix seconds. */
  t: number;
  v: number;
}

export interface PrometheusClient {
  /** One value per series at `time`. */
  query(expr: string, time: Date): Promise<Sample[]>;
  /** The samples of the first series between `start` and `end`, every `stepSeconds`. */
  queryRange(
    expr: string,
    start: Date,
    end: Date,
    stepSeconds: number,
  ): Promise<Sample[]>;
  /** True when Prometheus says it is ready. */
  ready(): Promise<boolean>;
}

export interface PrometheusClientOptions {
  baseUrl: string;
  fetch: FetchLike;
  timeoutMs: number;
  /** Called after every call: whether Prometheus answered. */
  onExchange?: (ok: boolean) => void;
}

const log = getLogger("prometheus");

type ApiBody = {
  status?: unknown;
  data?: { resultType?: unknown; result?: unknown };
};

function toSample(pair: unknown): Sample | undefined {
  if (!Array.isArray(pair) || pair.length !== 2) return undefined;
  const t = Number(pair[0]);
  const v = Number(pair[1]);
  // Prometheus writes NaN and ±Inf as strings; they are not readings.
  if (!Number.isFinite(t) || !Number.isFinite(v)) return undefined;
  return { t, v };
}

export function createPrometheusClient(
  options: PrometheusClientOptions,
): PrometheusClient {
  const base = options.baseUrl.replace(/\/+$/, "");

  async function api(
    path: string,
    params: Record<string, string>,
  ): Promise<{ resultType: string; result: unknown[] }> {
    let body: ApiBody;
    try {
      const response = await options.fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      if (!response.ok) throw new Error(`status ${response.status}`);
      body = (await response.json()) as ApiBody;
    } catch {
      options.onExchange?.(false);
      throw new IntegrationError("upstream_unavailable");
    }
    options.onExchange?.(true);
    const result = body.data?.result;
    if (
      body.status !== "success" ||
      typeof body.data?.resultType !== "string" ||
      !Array.isArray(result)
    )
      throw new IntegrationError("upstream_unavailable");
    if (result.length > MAX_SERIES) {
      log.warn("prometheus.too_many_series", { count: result.length });
      throw new IntegrationError("internal");
    }
    return { resultType: body.data.resultType, result };
  }

  return {
    async query(expr, time) {
      const { resultType, result } = await api("/api/v1/query", {
        query: expr,
        time: String(time.getTime() / 1000),
      });
      if (resultType !== "vector")
        throw new IntegrationError("upstream_unavailable");
      return result
        .map((r) => toSample((r as { value?: unknown }).value))
        .filter((s): s is Sample => s !== undefined);
    },
    async queryRange(expr, start, end, stepSeconds) {
      const { resultType, result } = await api("/api/v1/query_range", {
        query: expr,
        start: String(start.getTime() / 1000),
        end: String(end.getTime() / 1000),
        step: String(stepSeconds),
      });
      if (resultType !== "matrix")
        throw new IntegrationError("upstream_unavailable");
      const first = result[0] as { values?: unknown } | undefined;
      if (!first || !Array.isArray(first.values)) return [];
      return first.values
        .map(toSample)
        .filter((s): s is Sample => s !== undefined);
    },
    async ready() {
      try {
        const response = await options.fetch(`${base}/-/ready`, {
          signal: AbortSignal.timeout(options.timeoutMs),
        });
        options.onExchange?.(response.ok);
        return response.ok;
      } catch {
        options.onExchange?.(false);
        return false;
      }
    },
  };
}
