// Phase 12: Prometheus instances in brokk-core. Each instance in the
// instance file (BROKK_PROMETHEUS_INSTANCES_FILE, read by loadConfig) is an
// integration of its own: a registry entry whose client reaches
// brokk-prometheus under the instance's prefix, and a row of `integrations`
// upserted at start (the set of instances is configuration, not a
// migration). An instance taken out of the file keeps its row and its
// grants; it is simply not offered until it is put back.

import {
  createIntegrationClient,
  instancePath,
  prometheusDeclaration,
  type FetchLike,
  type PrometheusInstance,
} from "@brokk/integration-api";
import type { Config } from "../config.js";
import type { Q } from "../runs/sql.js";
import type { RegisteredIntegration } from "./registry.js";

let current: readonly PrometheusInstance[] = [];

/** The instances this process serves (set at start from the config). */
export function prometheusInstances(): readonly PrometheusInstance[] {
  return current;
}

/** For main.ts and tests. */
export function setPrometheusInstances(
  list: readonly PrometheusInstance[],
): void {
  current = list;
}

/** One registry entry per instance, with `prometheus` on. */
export function prometheusEntries(
  config: Pick<Config, "features" | "featureSettings" | "prometheusInstances">,
  fetch?: FetchLike,
): RegisteredIntegration[] {
  if (!config.features.has("prometheus")) return [];
  const base = (config.featureSettings["BROKK_PROMETHEUS_URL"] ?? "").replace(
    /\/+$/,
    "",
  );
  return (config.prometheusInstances ?? []).map((i) => ({
    name: i.name,
    expected: prometheusDeclaration(i),
    coreReads: [],
    client: createIntegrationClient({
      baseUrl: `${base}${instancePath(i.name)}`,
      token: config.featureSettings["BROKK_PROMETHEUS_API_TOKEN"] ?? "",
      integration: i.name,
      ...(fetch ? { fetch } : {}),
    }),
  }));
}

/** An instance's name is already a skill's: the instance file must rename it. */
export class InstanceNameTaken extends Error {
  override readonly name = "InstanceNameTaken";
  constructor(readonly instance: string) {
    super(`instance ${instance} has the name of a skill`);
  }
}

/** Each instance as a row of `integrations` (grants refer to it), read only. */
export async function registerPrometheusInstances(
  sql: Q,
  list: readonly PrometheusInstance[],
): Promise<void> {
  for (const i of list) {
    const rows = await sql<{ requires_sandbox: boolean }[]>`
      select requires_sandbox from integrations where name = ${i.name}`;
    if (rows[0]?.requires_sandbox) throw new InstanceNameTaken(i.name);
    await sql`
      insert into integrations (name, capabilities, requires_sandbox)
      values (${i.name}, ${["read"]}::text[], false)
      on conflict (name) do update set capabilities = excluded.capabilities`;
  }
}
