// origin.ts against apps/harness/origin-tools.json and the agent files:
// the copy agrees with the table, and each agent allows exactly its
// origin's brokk tools (addendum, "Done when": "origin-tools.json and
// origin.ts agree, and each agent file allows exactly its origin's tools").

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allTools } from "../tools/index.js";
import {
  AGENT_FOR_ORIGIN,
  CHECKPOINT_AGENT,
  FIXED_TOOLS,
  ORIGIN_TOOLS,
  ORIGINS,
  originAllows,
  openCodeName,
} from "./origin.js";

const HARNESS = join(import.meta.dirname, "..", "..", "..", "harness");

/** Comments and trailing commas removed, then JSON. Enough for the agent files. */
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

type Rule = {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
};

function match(pattern: string, value: string): boolean {
  const re = new RegExp(
    `^${pattern
      .split("*")
      .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
  return re.test(value);
}

/** Last match wins; OpenCode's base list allows everything first. */
function evaluate(
  rules: readonly Rule[],
  action: string,
  resource = "*",
): string {
  let effect = "allow";
  for (const r of rules)
    if (match(r.action, action) && match(r.resource, resource))
      effect = r.effect;
  return effect;
}

function agentRules(id: string): Rule[] {
  const a = parseJsonc(
    readFileSync(join(HARNESS, "agents", `${id}.jsonc`), "utf8"),
  ) as { permissions: Rule[] };
  return a.permissions;
}

const ctx = { integrations: () => ["line"] };
const READ_TOOLS = allTools(ctx)
  .map((t) => t.name)
  .filter((n) => n.startsWith("read_"));

describe("origin.ts", () => {
  it("has the addendum's table", () => {
    for (const o of ["timer", "trigger", "handed_task", "watch"] as const)
      expect(ORIGIN_TOOLS[o]).toEqual([
        "read_*",
        "feed_post",
        "alert_raise",
        "memory_search",
        "memory_read",
        "memory_write",
        "propose_action",
        "line_send_chats",
        "line_send",
        "view_render",
        "view_image",
        "web_search",
        "web_fetch",
        "shell_run",
      ]);
    expect(ORIGIN_TOOLS.owner).toContain("timer_create");
    for (const t of ["web_search", "web_fetch", "shell_run"])
      expect(ORIGIN_TOOLS.owner).toContain(t);
    expect(ORIGIN_TOOLS.owner).toContain("view_render");
    expect(ORIGIN_TOOLS.owner).toContain("view_image");
    expect(ORIGIN_TOOLS.owner).toContain("shared_page_request");
    expect(ORIGIN_TOOLS.owner).toContain("memory_write");
    expect(ORIGIN_TOOLS.owner).toContain("propose_action");
    for (const o of ["timer", "trigger", "handed_task", "watch"] as const) {
      for (const t of [
        "schedules_list",
        "timer_create",
        "trigger_edit",
        "watch_create",
        "watch_edit",
        "setting_change",
        "handoff_request",
        "shared_page_request",
      ]) {
        expect(originAllows(o, t)).toBe(false);
      }
      for (const t of [
        "memory_search",
        "memory_read",
        "memory_write",
        "propose_action",
        "line_send_chats",
        "line_send",
        "view_render",
        "view_image",
        "web_search",
        "web_fetch",
        "shell_run",
      ]) {
        expect(originAllows(o, t)).toBe(true);
      }
      expect(originAllows(o, "read_line_messages_in_window")).toBe(true);
    }
    for (const t of FIXED_TOOLS)
      expect(originAllows("checkpoint", t)).toBe(false);
    expect(originAllows("checkpoint", "read_line_chats_active")).toBe(false);
  });

  it("lists no tool, in any origin, that writes a tool grant or an internal access list (Phase 7), and only the owner's integration_access card (Phase 9)", () => {
    // Phase 9: integration_access is the one exception, and only in an
    // owner conversation: it stores a card the owner confirms. Tool grants
    // (browser, shell) and internal access stay out of every tool.
    const every = new Set(ORIGINS.flatMap((o) => [...ORIGIN_TOOLS[o]]));
    for (const t of every) {
      if (t === "integration_access") continue;
      expect(t).not.toMatch(/grant|home|internal|access|hostname|permission/);
    }
    for (const o of ORIGINS)
      expect(originAllows(o, "integration_access")).toBe(o === "owner");
    // The tools that change settings are the owner's schedule tools,
    // setting_change (targetCalendar and targetTaskList only, Phase 3) and
    // the requests; none of them takes a grant or a hostname.
    const names = allTools({ integrations: () => ["line", "caldav"] });
    for (const tool of names) {
      const props = Object.keys(tool.inputSchema.properties);
      for (const p of props)
        expect(`${tool.name}.${p}`).not.toMatch(
          /grant|internalAccess|home_access|hostnames|toolGrants/i,
        );
    }
  });

  it("agrees with apps/harness/origin-tools.json", () => {
    const copy = JSON.parse(
      readFileSync(join(HARNESS, "origin-tools.json"), "utf8"),
    ) as {
      toolPrefix: string;
      readPattern: string;
      origins: Record<string, string[]>;
      agents: Record<string, string | null>;
    };
    expect(copy.toolPrefix).toBe("brokk_");
    expect(copy.readPattern).toBe("read_*");
    expect(Object.keys(copy.origins).sort()).toEqual([...ORIGINS].sort());
    for (const o of ORIGINS)
      expect([...(copy.origins[o] ?? [])].sort()).toEqual(
        [...ORIGIN_TOOLS[o]].sort(),
      );
    const agents: Record<string, string | null> = { [CHECKPOINT_AGENT]: null };
    for (const o of ORIGINS) agents[AGENT_FOR_ORIGIN[o]] = o;
    expect(copy.agents).toEqual(agents);
  });

  it("each agent file allows exactly its origin's brokk tools", () => {
    const every = [...FIXED_TOOLS, ...READ_TOOLS];
    const byAgent: Record<string, readonly string[]> = {
      [CHECKPOINT_AGENT]: [],
    };
    for (const o of ORIGINS) {
      byAgent[AGENT_FOR_ORIGIN[o]] = every.filter((t) => originAllows(o, t));
    }
    for (const [agent, allowed] of Object.entries(byAgent)) {
      const rules = agentRules(agent);
      for (const tool of every) {
        expect(`${agent} ${tool} ${evaluate(rules, openCodeName(tool))}`).toBe(
          `${agent} ${tool} ${allowed.includes(tool) ? "allow" : "deny"}`,
        );
      }
      // A made-up tool and the dangerous built-ins are denied for every agent.
      for (const action of [
        "zz_unknown_tool",
        "shell",
        "edit",
        "webfetch",
        "execute",
        "brokk_zz",
      ]) {
        expect(`${agent} ${action} ${evaluate(rules, action)}`).toBe(
          `${agent} ${action} deny`,
        );
      }
    }
  });

  it("offers no tool outside the table, and every tool in it once Phases 4 and 5 built theirs", () => {
    // With both integrations on; propose_action exists only with caldav.
    const names = allTools({ integrations: () => ["line", "caldav"] }).map(
      (t) => t.name,
    );
    const fixed = names.filter((n) => !n.startsWith("read_"));
    for (const n of fixed) expect(FIXED_TOOLS).toContain(n);
    expect(new Set(fixed).size).toBe(fixed.length);
    // Phases 4 and 5 are built, so every tool in the table is offered.
    expect(FIXED_TOOLS.filter((t) => !fixed.includes(t))).toEqual([]);
    expect(READ_TOOLS.sort()).toEqual([
      "read_line_chats_active",
      "read_line_messages_in_chat",
      "read_line_messages_in_window",
    ]);
    expect(
      allTools({ integrations: () => [] }).some((t) =>
        t.name.startsWith("read_"),
      ),
    ).toBe(false);
  });
});
