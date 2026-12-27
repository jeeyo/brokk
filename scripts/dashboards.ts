// Checks brokk's Grafana dashboards and alert rules, and packs the
// dashboards as ConfigMaps for whoever deploys brokk.
//
//   node scripts/dashboards.ts check                  validates
//                                      dashboards/*.json and
//                                      dashboards/alerts.yaml
//   node scripts/dashboards.ts configmaps [namespace] prints one ConfigMap
//                                      per dashboard, labelled for Grafana's
//                                      dashboard sidecar, to stdout
//
// No packages beyond Node's own: the metric names come from
// dashboards/names.ts.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prometheusLabels, seriesIndex } from "../dashboards/names.ts";
import type { Metric } from "../dashboards/names.ts";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export interface DashboardSpec {
  readonly file: string;
  readonly uid: string;
  readonly title: string;
  readonly configMap: string;
}

export const DASHBOARDS: readonly DashboardSpec[] = [
  {
    file: "brokk-overview.json",
    uid: "brokk-overview",
    title: "brokk — Overview",
    configMap: "brokk-dashboard-overview",
  },
  {
    file: "brokk-runs.json",
    uid: "brokk-runs",
    title: "brokk — Runs and the model",
    configMap: "brokk-dashboard-runs",
  },
  {
    file: "brokk-integrations.json",
    uid: "brokk-integrations",
    title: "brokk — Integrations and requests",
    configMap: "brokk-dashboard-integrations",
  },
  {
    file: "brokk-sandboxes.json",
    uid: "brokk-sandboxes",
    title: "brokk — Sandboxes",
    configMap: "brokk-dashboard-sandboxes",
  },
  {
    file: "brokk-decisions.json",
    uid: "brokk-decisions",
    title: "brokk — Decisions and watches",
    configMap: "brokk-dashboard-decisions",
  },
];

export const RULES_PATH = "dashboards/alerts.yaml";

/** Series outside brokk's catalogue that a query may name, with their labels. */
const OTHER_SERIES: ReadonlyMap<string, readonly string[]> = new Map([
  // The brokk-postgresql scrape job (kube-prometheus-stack patch).
  ["up", ["job", "instance"]],
  // CloudNativePG's own, from the same job.
  ["cnpg_pg_database_size_bytes", ["job", "instance", "datname"]],
  ["cnpg_backends_total", ["job", "instance", "datname", "state"]],
]);

const PROMQL_WORDS = new Set([
  // aggregations and their modifiers
  "sum",
  "min",
  "max",
  "avg",
  "count",
  "group",
  "stddev",
  "stdvar",
  "topk",
  "bottomk",
  "quantile",
  "count_values",
  "by",
  "without",
  "on",
  "ignoring",
  "group_left",
  "group_right",
  "offset",
  "bool",
  "and",
  "or",
  "unless",
  // functions
  "abs",
  "absent",
  "ceil",
  "clamp_min",
  "clamp_max",
  "delta",
  "deriv",
  "floor",
  "histogram_quantile",
  "idelta",
  "increase",
  "irate",
  "label_replace",
  "max_over_time",
  "min_over_time",
  "avg_over_time",
  "sum_over_time",
  "count_over_time",
  "last_over_time",
  "rate",
  "resets",
  "round",
  "scalar",
  "sort",
  "sort_desc",
  "time",
  "timestamp",
  "vector",
]);

export interface PromQuery {
  readonly where: string;
  readonly expr: string;
  /** Labels a legend shows, e.g. `{{run_origin}}` gives `run_origin`. */
  readonly legendLabels: readonly string[];
}

/** The problems in one PromQL expression; empty when it is fine. */
export function checkPromQL(query: PromQuery): string[] {
  const problems: string[] = [];
  const index = seriesIndex();
  // Strings first, so their contents are not read as names.
  let rest = query.expr.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const labels: string[] = [];
  rest = rest.replace(/\{([^}]*)\}/g, (_m, inner: string) => {
    for (const m of inner.matchAll(
      /([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:=~|!~|!=|=)/g,
    ))
      labels.push(m[1] ?? "");
    return " ";
  });
  rest = rest.replace(
    /\b(by|without|on|ignoring|group_left|group_right)\s*\(([^)]*)\)/g,
    (_m, _kw: string, inner: string) => {
      for (const l of inner.split(",")) if (l.trim()) labels.push(l.trim());
      return " ";
    },
  );
  rest = rest.replace(/\[[^\]]*\]/g, " ");
  const names = new Set<string>();
  for (const m of rest.matchAll(/(?<![0-9.])\b[a-zA-Z_:][a-zA-Z0-9_:]*\b/g)) {
    if (!PROMQL_WORDS.has(m[0])) names.add(m[0]);
  }
  if (names.size === 0) problems.push(`${query.where}: names no metric`);
  const allowed = new Set<string>(["__name__"]);
  for (const name of names) {
    const metric: Metric | undefined = index.get(name);
    const other = OTHER_SERIES.get(name);
    if (metric) for (const l of prometheusLabels(metric)) allowed.add(l);
    else if (other) for (const l of other) allowed.add(l);
    else
      problems.push(`${query.where}: "${name}" is not in dashboards/names.ts`);
  }
  for (const label of [...labels, ...query.legendLabels]) {
    if (!allowed.has(label))
      problems.push(
        `${query.where}: label "${label}" is not an attribute of the metrics it names`,
      );
  }
  return problems;
}

type Json = unknown;

function isObject(v: Json): v is Record<string, Json> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function walk(v: Json, visit: (o: Record<string, Json>) => void): void {
  if (Array.isArray(v)) for (const x of v) walk(x, visit);
  else if (isObject(v)) {
    visit(v);
    for (const x of Object.values(v)) walk(x, visit);
  }
}

/** Every Prometheus query in a dashboard. */
export function promQueries(dashboard: Json): PromQuery[] {
  const out: PromQuery[] = [];
  const panels =
    isObject(dashboard) && Array.isArray(dashboard.panels)
      ? dashboard.panels
      : [];
  for (const panel of panels) {
    if (!isObject(panel) || !Array.isArray(panel.targets)) continue;
    const panelDs = isObject(panel.datasource)
      ? panel.datasource.type
      : undefined;
    for (const target of panel.targets) {
      if (!isObject(target)) continue;
      const ds = isObject(target.datasource) ? target.datasource.type : panelDs;
      if (ds !== "prometheus") continue;
      const legend =
        typeof target.legendFormat === "string" ? target.legendFormat : "";
      out.push({
        where: `panel "${String(panel.title)}" ${String(target.refId)}`,
        expr: String(target.expr ?? ""),
        legendLabels: [
          ...legend.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g),
        ].map((m) => m[1] ?? ""),
      });
    }
  }
  return out;
}

const DATASOURCE_UIDS: Readonly<Record<string, string>> = {
  prometheus: "${datasource}",
  loki: "loki",
  tempo: "tempo",
};

/** The problems in one dashboard; empty when it is fine. */
export function checkDashboard(spec: DashboardSpec, text: string): string[] {
  const p: string[] = [];
  const at = (s: string) => p.push(`${spec.file}: ${s}`);
  let d: Json;
  try {
    d = JSON.parse(text);
  } catch (err) {
    return [`${spec.file}: does not parse (${(err as Error).message})`];
  }
  if (!isObject(d)) return [`${spec.file}: is not an object`];
  if (d.uid !== spec.uid) at(`uid is ${String(d.uid)}, not ${spec.uid}`);
  if (d.title !== spec.title)
    at(`title is ${String(d.title)}, not ${spec.title}`);
  if (d.id !== null) at("id is not null");
  if (d.schemaVersion !== 39) at("schemaVersion is not 39");
  if (d.refresh !== "1m") at("refresh is not 1m");
  const time = isObject(d.time) ? d.time : {};
  if (time.from !== "now-24h" || time.to !== "now")
    at("range is not the last 24 hours");
  if (!Array.isArray(d.tags) || !d.tags.includes("brokk"))
    at("has no tag brokk");
  const vars =
    isObject(d.templating) && Array.isArray(d.templating.list)
      ? d.templating.list
      : [];
  if (
    !vars.some(
      (v) =>
        isObject(v) &&
        v.name === "datasource" &&
        v.type === "datasource" &&
        v.query === "prometheus",
    )
  )
    at("has no datasource variable of type prometheus");
  const links = Array.isArray(d.links) ? d.links : [];
  for (const other of DASHBOARDS) {
    if (other.uid === spec.uid) continue;
    if (!links.some((l) => isObject(l) && l.url === `/d/${other.uid}`))
      at(`has no link to ${other.uid}`);
  }
  walk(d, (o) => {
    if (!isObject(o.datasource)) return;
    const type = o.datasource.type;
    if (typeof type !== "string" || !(type in DATASOURCE_UIDS)) return;
    if (o.datasource.uid !== DATASOURCE_UIDS[type])
      at(
        `a ${type} data source has uid ${String(o.datasource.uid)}, not ${DATASOURCE_UIDS[type]}`,
      );
  });
  for (const q of promQueries(d))
    for (const problem of checkPromQL(q)) at(problem);
  return p;
}

/** The PromQL expressions of the monitoring rules file. */
export function ruleQueries(yaml: string): PromQuery[] {
  const out: PromQuery[] = [];
  let alert = "";
  for (const line of yaml.split("\n")) {
    const a = /^\s*-\s*alert:\s*(\S+)/.exec(line);
    if (a) alert = a[1] ?? "";
    const e = /^\s*expr:\s*(.+)$/.exec(line);
    if (e) {
      let expr = (e[1] ?? "").trim();
      if (expr.startsWith("'") && expr.endsWith("'"))
        expr = expr.slice(1, -1).replace(/''/g, "'");
      out.push({ where: `rule ${alert}`, expr, legendLabels: [] });
    }
  }
  return out;
}

/** The ConfigMaps, from each dashboard's JSON text; in `namespace` when given. */
export function renderYaml(
  texts: readonly string[],
  namespace?: string,
): string {
  const docs = DASHBOARDS.map((spec, i) => {
    const body = (texts[i] ?? "")
      .replace(/\n+$/, "")
      .split("\n")
      .map((l) => (l === "" ? "" : `    ${l}`))
      .join("\n");
    return [
      "apiVersion: v1",
      "kind: ConfigMap",
      "metadata:",
      `  name: ${spec.configMap}`,
      ...(namespace ? [`  namespace: ${namespace}`] : []),
      "  labels:",
      '    grafana_dashboard: "1"',
      "data:",
      `  ${spec.uid}.json: |`,
      body,
    ].join("\n");
  });
  return (
    "# Written by `node scripts/dashboards.ts configmaps` from brokk's\n" +
    "# dashboards/*.json. Do not edit: change the JSON and run it again.\n" +
    docs.map((d) => `---\n${d}\n`).join("")
  );
}

export function readDashboards(root = ROOT): string[] {
  return DASHBOARDS.map((d) =>
    readFileSync(join(root, "dashboards", d.file), "utf8"),
  );
}

/** Every problem found by `check`; empty when all is well. */
export function check(root = ROOT): string[] {
  const texts = readDashboards(root);
  const problems = DASHBOARDS.flatMap((spec, i) =>
    checkDashboard(spec, texts[i] ?? ""),
  );
  let rules = "";
  try {
    rules = readFileSync(join(root, RULES_PATH), "utf8");
  } catch {
    problems.push(`${RULES_PATH}: missing`);
  }
  if (rules) {
    const queries = ruleQueries(rules);
    if (queries.length === 0) problems.push(`${RULES_PATH}: holds no expr`);
    for (const q of queries)
      problems.push(...checkPromQL(q).map((s) => `${RULES_PATH}: ${s}`));
  }
  return problems;
}

function main(argv: readonly string[]): number {
  const command = argv[0];
  if (command === "configmaps" && argv.length <= 2) {
    const namespace = argv[1];
    if (
      namespace !== undefined &&
      !/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(namespace)
    ) {
      process.stderr.write(`not a namespace name: ${namespace}\n`);
      return 2;
    }
    process.stdout.write(renderYaml(readDashboards(), namespace));
    return 0;
  }
  if (command === "check") {
    const problems = check();
    for (const problem of problems) process.stderr.write(`${problem}\n`);
    if (problems.length > 0) return 1;
    process.stdout.write(
      `dashboards: ${DASHBOARDS.length} dashboards and the rules are fine\n`,
    );
    return 0;
  }
  process.stderr.write(
    "usage: node scripts/dashboards.ts check | configmaps [namespace]\n",
  );
  return 2;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = main(process.argv.slice(2));
}
