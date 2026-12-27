// Phase 12: the read tools of each Prometheus instance, built from the
// instance file: `read_<name>_now`, `read_<name>_history` and, for an
// instance with a forecast source, `read_<name>_forecast`. Their
// descriptions carry every signal's meaning and unit and every location's
// name, so the model knows the whole catalogue without a lookup call.
//
// Answered by brokk-prometheus through the registry. Like the calendar's
// reads they are not an event source: they do not count toward the message
// limit and write no `run_reads` row. Times are given in the platform zone.
// Results are quoted data like every tool result; their text comes from the
// instance file (signal and location names, condition words), never from a
// Prometheus label value.

import {
  IntegrationError,
  PROMETHEUS_FORECAST,
  PROMETHEUS_HISTORY,
  PROMETHEUS_NOW,
  prometheusReads,
  type PrometheusInstance,
  type ReadDescription,
} from "@brokk/integration-api";
import { botUserId } from "../memory/pages.js";
import { checkGrant, GrantError } from "../integrations/grants.js";
import { integrationReader } from "../integrations/registry.js";
import { localIso } from "../requests/dates.js";
import { readToolName, schemaOf } from "./integration-read.js";
import { ToolError, type ToolDef } from "./types.js";

const TIME_KEYS = new Set(["observedAt", "time", "at", "from", "to"]);

/** The result with every instant written in the platform zone. */
export function prometheusInZone(v: unknown, tz: string): unknown {
  if (Array.isArray(v)) return v.map((x) => prometheusInZone(x, tz));
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [
        k,
        TIME_KEYS.has(k) &&
        typeof x === "string" &&
        /T\d{2}:\d{2}/.test(x) &&
        !Number.isNaN(Date.parse(x))
          ? localIso(new Date(x), tz)
          : prometheusInZone(x, tz),
      ]),
    );
  }
  return v;
}

function catalogue(i: PrometheusInstance): string {
  const locations = Object.entries(i.locations)
    .map(([k, name]) => `${k} (${name})`)
    .join(", ");
  const signals = Object.entries(i.signals)
    .map(
      ([k, s]) =>
        `${k}: ${s.help}${s.unit ? ` (${s.unit})` : ""}${
          s.kind === "wmo_code" ? ", also given in words" : ""
        }`,
    )
    .join("; ");
  return `Locations: ${locations}. Signals: ${signals}.`;
}

/** What the model is told each read does. */
export function prometheusDescription(
  i: PrometheusInstance,
  read: string,
): string {
  const about = `${i.title}: ${i.description}`;
  if (read === PROMETHEUS_NOW)
    return (
      `${about} Read every signal now at one \`location\`, each with its unit, ` +
      "when the source took the reading (`observedAt`) and whether it is `stale` " +
      "(the source has not updated in time: say how old it is instead of giving it as current). " +
      "`reason: no_reading` means the source has no reading for it now; say so, never estimate one. " +
      catalogue(i)
    );
  if (read === PROMETHEUS_HISTORY)
    return (
      `${about} Read one \`signal\` at one \`location\` between \`from\` and \`to\` ` +
      "(the last 15 days at most). `summary`: `points` (default, at most 96 points, " +
      "no closer than 15 minutes), or `avg`, `min` or `max` for one number over the " +
      "whole window (`min` and `max` also give when). " +
      catalogue(i)
    );
  if (read === PROMETHEUS_FORECAST) {
    const fields = Object.values(i.forecast?.fields ?? {}).join(", ");
    return (
      `${about} Read the hourly forecast at one \`location\` from \`from\` to \`to\` ` +
      "(default: the next 24 hours; at most 48 hours ahead). Each hour gives some of: " +
      `${fields}. ` +
      catalogue(i)
    );
  }
  return `${about} Read ${read}.`;
}

function fail(err: unknown): never {
  if (err instanceof ToolError) throw err;
  if (err instanceof GrantError) throw new ToolError("not_granted");
  if (err instanceof IntegrationError) {
    if (err.code === "bad_input") throw new ToolError("bad_input", err.field);
    throw new ToolError("integration_unavailable");
  }
  throw new ToolError("internal");
}

function tool(i: PrometheusInstance, read: ReadDescription): ToolDef {
  return {
    name: readToolName(i.name, read.name),
    description: prometheusDescription(i, read.name),
    inputSchema: schemaOf(read.input),
    readIntegration: i.name,
    outsideTransaction: true,
    async run(args, { run, ctx, q }) {
      try {
        await checkGrant(ctx.grants, run.botId, i.name, "read");
        const reader = integrationReader();
        if (!reader) throw new ToolError("integration_unavailable");
        // Every user gets the same readings; the account is the bot's user
        // as for every integration call.
        const account = await botUserId(q, run.botId);
        if (!account) throw new ToolError("not_found");
        const out = await reader(i.name, account, read.name, args);
        return { items: [prometheusInZone(out, ctx.config.timeZone)] };
      } catch (err) {
        fail(err);
      }
    },
  };
}

/** The read tools of the instances switched on in this process. */
export function prometheusTools(
  instances: readonly PrometheusInstance[],
  integrations: readonly string[],
): ToolDef[] {
  return instances
    .filter((i) => integrations.includes(i.name))
    .flatMap((i) => prometheusReads(i).map((r) => tool(i, r)));
}
