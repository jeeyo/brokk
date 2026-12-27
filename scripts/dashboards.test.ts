import { describe, expect, it } from "vitest";
import {
  METRICS,
  prometheusLabel,
  prometheusName,
  prometheusSeries,
} from "../dashboards/names.ts";
import {
  DASHBOARDS,
  check,
  checkDashboard,
  checkPromQL,
  readDashboards,
  renderYaml,
} from "./dashboards.ts";

const q = (expr: string, legendLabels: string[] = []) => ({
  where: "test",
  expr,
  legendLabels,
});

describe("the naming rule", () => {
  const byName = (n: string) => {
    const m = METRICS.find((x) => x.name === n);
    if (!m) throw new Error(`no metric ${n}`);
    return m;
  };

  it("turns dots to underscores and adds _total and unit suffixes", () => {
    expect(prometheusName(byName("brokk.http.requests"))).toBe(
      "brokk_http_requests_total",
    );
    expect(prometheusName(byName("brokk.http.duration"))).toBe(
      "brokk_http_duration_milliseconds",
    );
    expect(prometheusName(byName("brokk.retention.last_success"))).toBe(
      "brokk_retention_last_success_seconds",
    );
    expect(prometheusName(byName("brokk.db.pool.in_use"))).toBe(
      "brokk_db_pool_in_use",
    );
    expect(prometheusName(byName("brokk.view_images.bytes"))).toBe(
      "brokk_view_images_bytes",
    );
    expect(prometheusSeries(byName("brokk.run.tokens"))).toEqual([
      "brokk_run_tokens_bucket",
      "brokk_run_tokens_sum",
      "brokk_run_tokens_count",
    ]);
    expect(prometheusLabel("run.origin")).toBe("run_origin");
  });

  it("lists every metric once", () => {
    const names = METRICS.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("checkPromQL", () => {
  it("accepts catalogue metrics and their labels", () => {
    expect(
      checkPromQL(
        q(
          "sum by (run_origin) (rate(brokk_run_duration_milliseconds_bucket[1h]))",
          ["run_origin"],
        ),
      ),
    ).toEqual([]);
    expect(checkPromQL(q('max(up{job="brokk-postgresql"})'))).toEqual([]);
  });

  it("refuses an unknown metric, an unknown label and an unknown legend label", () => {
    expect(checkPromQL(q("sum(brokk_nothing_total)"))).toHaveLength(1);
    expect(checkPromQL(q('sum(brokk_runs_total{message="x"})'))).toHaveLength(
      1,
    );
    expect(checkPromQL(q("sum by (text) (brokk_runs_total)"))).toHaveLength(1);
    expect(checkPromQL(q("sum(brokk_runs_total)", ["chat_name"]))).toHaveLength(
      1,
    );
  });
});

describe("checkDashboard", () => {
  it("refuses a hard-coded Prometheus uid and a wrong id", () => {
    const [spec] = DASHBOARDS;
    const [text] = readDashboards();
    if (!spec || !text) throw new Error("no dashboards");
    const d = JSON.parse(text);
    d.id = 3;
    d.panels[0].datasource = { type: "prometheus", uid: "abc123" };
    const problems = checkDashboard(spec, JSON.stringify(d));
    expect(problems.some((p) => p.includes("id is not null"))).toBe(true);
    expect(problems.some((p) => p.includes("abc123"))).toBe(true);
  });
});

describe("the repository", () => {
  it("passes check: the dashboards and the alert rules", () => {
    expect(check()).toEqual([]);
  });

  it("packs one ConfigMap per dashboard, in a namespace only when asked", () => {
    const texts = readDashboards();
    const bare = renderYaml(texts);
    expect(bare.match(/^kind: ConfigMap$/gm)).toHaveLength(DASHBOARDS.length);
    expect(bare).not.toContain("namespace:");
    for (const d of DASHBOARDS)
      expect(bare).toContain(`  name: ${d.configMap}\n`);
    expect(renderYaml(texts, "grafana")).toContain("  namespace: grafana\n");
  });
});
