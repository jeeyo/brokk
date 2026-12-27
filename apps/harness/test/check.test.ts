// The start-up check on the shipped agent files, on OpenCode's effective
// rules (base rules first, browser denies appended, as C6 q10 saw from
// agent.get), and on changed rules that must fail.
import { describe, expect, it } from "vitest";
import { checkAgentRules, checkAgents } from "../src/check.js";
import type { Rule } from "../src/rules.js";
import {
  AGENT_IDS,
  loadAgentFiles,
  loadOriginTools,
  type AgentFile,
} from "../src/settings-file.js";
import { HARNESS_DIR } from "./helpers.js";

const agents = await loadAgentFiles(HARNESS_DIR);
const table = await loadOriginTools(HARNESS_DIR);
const byId = (id: string) => agents.find((a) => a.id === id) as AgentFile;

/** What OpenCode 2.3.0's agent.get returned around an agent's own rules (C6 q10). */
function effective(rules: readonly Rule[]): Rule[] {
  return [
    { action: "*", resource: "*", effect: "allow" },
    { action: "read", resource: "*.env", effect: "ask" },
    { action: "read", resource: "*.env.*", effect: "ask" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    ...rules,
    { action: "browser", resource: "*", effect: "deny" },
    { action: "skill", resource: "browser", effect: "deny" },
  ];
}

const rulesMap = (change?: (id: string, r: Rule[]) => Rule[]) =>
  new Map(
    agents.map((a) => [
      a.id,
      change ? change(a.id, [...a.permissions]) : a.permissions,
    ]),
  );

describe("start-up check", () => {
  it("passes for the five shipped agent files", () => {
    expect(agents.map((a) => a.id)).toEqual([...AGENT_IDS]);
    expect(checkAgents(rulesMap(), table)).toEqual([]);
  });

  it("passes for the shipped files as OpenCode reports them (effective rules)", () => {
    expect(
      checkAgents(
        rulesMap((_id, r) => effective(r)),
        table,
      ),
    ).toEqual([]);
  });

  it("each agent's system text ends with its marker", () => {
    for (const a of agents) {
      expect(a.system.endsWith(`[brokk-agent:${a.id}]`)).toBe(true);
      expect(a.system).toContain("skill");
      expect(a.system).toContain("<quoted-data>");
    }
    expect(byId("owner").system).toContain("conversation.md");
    for (const id of ["timer", "trigger", "handed-task", "watch"]) {
      expect(byId(id).system).toContain(
        "cannot create or change timers, triggers, settings or hand-offs",
      );
    }
  });

  it.each([
    ["timer", "shell"],
    ["timer", "edit"],
    ["owner", "webfetch"],
    ["trigger", "execute"],
    ["handed-task", "zz_unknown_tool"],
    ["checkpoint", "bash"],
    ["owner", "external_directory"],
    ["timer", "read"],
  ])("fails when %s allows %s", (agent, action) => {
    const failures = checkAgents(
      rulesMap((id, r) =>
        id === agent ? [...r, { action, resource: "*", effect: "allow" }] : r,
      ),
      table,
    );
    expect(failures.some((f) => f.agent === agent && f.action === action)).toBe(
      true,
    );
  });

  it("fails when timer allows a schedule tool", () => {
    const failures = checkAgentRules(
      "timer",
      [
        ...byId("timer").permissions,
        { action: "brokk_timer_create", resource: "*", effect: "allow" },
      ],
      table,
    );
    expect(failures).toEqual([
      { agent: "timer", action: "brokk_timer_create", effect: "allow" },
    ]);
  });

  it("fails when an agent allows every brokk tool by pattern", () => {
    const failures = checkAgentRules(
      "trigger",
      [
        ...byId("trigger").permissions,
        { action: "brokk_*", resource: "*", effect: "allow" },
      ],
      table,
    );
    expect(failures.map((f) => f.action)).toContain("brokk_handoff_request");
    expect(failures.map((f) => f.action)).toContain("brokk_zz_unknown_tool");
  });

  it("fails on an ask rule, and when the checkpoint agent allows any tool", () => {
    expect(
      checkAgentRules(
        "owner",
        [
          ...byId("owner").permissions,
          { action: "question", resource: "*", effect: "ask" },
        ],
        table,
      ).map((f) => [f.action, f.effect]),
    ).toContainEqual(["question", "ask"]);
    expect(
      checkAgentRules(
        "checkpoint",
        [
          ...byId("checkpoint").permissions,
          { action: "brokk_feed_post", resource: "*", effect: "allow" },
        ],
        table,
      ),
    ).toHaveLength(1);
  });

  it("fails when an agent no longer allows one of its own tools", () => {
    const failures = checkAgentRules(
      "owner",
      byId("owner").permissions.filter((r) => r.action !== "brokk_feed_post"),
      table,
    );
    expect(failures).toEqual([
      { agent: "owner", action: "brokk_feed_post", effect: "deny" },
    ]);
  });

  it("fails when an agent is missing", () => {
    const map = rulesMap();
    map.delete("handed-task");
    expect(checkAgents(map, table)).toEqual([
      { agent: "handed-task", action: "agent_missing" },
    ]);
  });

  it("allows the owner's file tools inside the directory, but no other agent's", () => {
    expect(checkAgentRules("owner", byId("owner").permissions, table)).toEqual(
      [],
    );
    const failures = checkAgentRules(
      "trigger",
      byId("trigger").permissions.map((r) =>
        r.action === "grep" ? { ...r, effect: "allow" as const } : r,
      ),
      table,
    );
    expect(failures.map((f) => f.action)).toEqual([
      "grep",
      "grep",
      "grep",
      "grep",
    ]);
  });

  it("agent files and origin-tools.json agree on every origin's tools", () => {
    const prefixed = (origin: string) =>
      (table.origins[origin] ?? []).map((t) => `brokk_${t}`).sort();
    for (const [agentId, origin] of Object.entries(table.agents)) {
      const allowed = byId(agentId)
        .permissions.filter(
          (r) => r.effect === "allow" && r.action.startsWith("brokk_"),
        )
        .map((r) => r.action)
        .sort();
      expect(allowed).toEqual(origin ? prefixed(origin) : []);
    }
  });
});
