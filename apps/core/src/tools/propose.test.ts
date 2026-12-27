// Which calendar tools are offered (Phase 5 addendum, "The propose tool"):
// propose_action and the five read_caldav_* tools only with the calendar
// server switched on; a CalDAV read returns its items with times in the
// platform zone and writes no run_reads row.

import { describe, expect, it } from "vitest";
import { RUNS_DEFAULTS } from "../config.js";
import { CaldavDouble, EVENTS } from "../requests/caldav-double.js";
import type { RunsContext } from "../runs/context.js";
import type { Q } from "../runs/sql.js";
import { allTools } from "./index.js";
import type { ToolRun } from "./types.js";

describe("calendar tools", () => {
  it("offers propose_action and the CalDAV reads only with caldav on", () => {
    const off = allTools({ integrations: () => ["line"] }).map((t) => t.name);
    expect(off).not.toContain("propose_action");
    expect(off.filter((n) => n.startsWith("read_caldav_"))).toEqual([]);
    const on = allTools({ integrations: () => ["line", "caldav"] });
    const names = on.map((t) => t.name);
    expect(names).toContain("propose_action");
    expect(names.filter((n) => n.startsWith("read_caldav_")).sort()).toEqual([
      "read_caldav_busy_on_day",
      "read_caldav_events_between",
      "read_caldav_get_item",
      "read_caldav_list_collections",
      "read_caldav_open_tasks",
    ]);
    for (const t of on.filter(
      (x) => x.name.includes("caldav") || x.name === "propose_action",
    ))
      expect(t.readIntegration).toBe("caldav");
  });

  it("answers a CalDAV read from the integration with times in the platform zone and records no read", async () => {
    const double = new CaldavDouble();
    double.addOwnerItem({
      itemRef: `${EVENTS}/a.ics`,
      title: "Lunch",
      start: "2026-11-21T05:00:00.000Z",
      end: "2026-11-21T06:00:00.000Z",
    });
    const tool = allTools({ integrations: () => ["caldav"] }).find(
      (t) => t.name === "read_caldav_events_between",
    );
    const queries: string[] = [];
    const q = ((s: TemplateStringsArray) => {
      queries.push(s.join("?"));
      return Promise.resolve([]);
    }) as unknown as Q;
    const ctx = {
      config: { ...RUNS_DEFAULTS, timeZone: "Asia/Bangkok" },
      caldav: double.access(),
    } as unknown as RunsContext;
    const run = { runId: "r", botId: "b", mode: "owner" } as ToolRun;
    const out = await tool?.run(
      { from: "2026-11-21", to: "2026-11-22" },
      { run, ctx, q },
    );
    expect(out?.items).toEqual([
      expect.objectContaining({
        title: "Lunch",
        start: "2026-11-21T12:00:00+07:00",
        end: "2026-11-21T13:00:00+07:00",
      }),
    ]);
    expect(queries).toEqual([]);
  });
});
