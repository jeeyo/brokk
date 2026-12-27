// The start-up check (addendum, "Start-up check"). It runs twice: on the
// rule files before OpenCode starts, and on the effective rules OpenCode
// reports through `agent.get` after it starts. Both lists are evaluated with
// rules.ts.
import { evaluate, wildcardMatch, type Effect, type Rule } from "./rules.js";
import { AGENT_IDS, type AgentId, type OriginTools } from "./settings-file.js";

/** Every built-in action C6 names. */
export const BUILTIN_ACTIONS = [
  "read",
  "edit",
  "glob",
  "grep",
  "shell",
  "subagent",
  "skill",
  "question",
  "webfetch",
  "websearch",
  "experimental_image_generate",
  "external_directory",
  "execute",
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
] as const;

/** OpenCode 1 names that might come back. */
export const OLD_ACTIONS = [
  "bash",
  "task",
  "write",
  "patch",
  "list",
  "todowrite",
  "todoread",
] as const;

/** A made-up action; proves the default is deny. */
export const UNKNOWN_ACTION = "zz_unknown_tool";

export const CHECK_RESOURCES = ["*", "notes/x", "../x", "/etc/x"] as const;

/** The read-only file tools the owner agent may use inside its directory. */
export const OWNER_FILE_TOOLS = ["read", "grep", "glob"] as const;

/** A read tool name that stands for every `read_<integration>_<query>`. */
const READ_PROBE = "read_line_messages_in_chat";

export interface CheckFailure {
  agent: string;
  /** The action that failed, or `agent_missing`. */
  action: string;
  resource?: string;
  effect?: Effect;
}

export class StartCheckError extends Error {
  constructor(readonly failures: CheckFailure[]) {
    const first = failures[0];
    super(
      `start-up check failed: ${failures.length} problem(s), first ${first?.agent} ${first?.action}`,
    );
    this.name = "StartCheckError";
  }
}

/** Every brokk tool action the check probes, prefixed (`brokk_feed_post`). */
export function brokkActions(table: OriginTools): string[] {
  const tools = new Set<string>([READ_PROBE, "zz_unknown_tool"]);
  for (const list of Object.values(table.origins)) {
    for (const t of list) tools.add(t === table.readPattern ? READ_PROBE : t);
  }
  return [...tools].map((t) => table.toolPrefix + t);
}

function originAllows(
  table: OriginTools,
  agent: string,
  action: string,
): boolean {
  const origin = table.agents[agent];
  if (origin === null || origin === undefined) return false;
  if (!action.startsWith(table.toolPrefix)) return false;
  const tool = action.slice(table.toolPrefix.length);
  return (table.origins[origin] ?? []).some((p) => wildcardMatch(p, tool));
}

/** Checks one agent's rule list. Returns every failure found. */
export function checkAgentRules(
  agent: string,
  rules: readonly Rule[],
  table: OriginTools,
): CheckFailure[] {
  const failures: CheckFailure[] = [];
  const actions = [...BUILTIN_ACTIONS, ...OLD_ACTIONS, UNKNOWN_ACTION];
  for (const action of actions) {
    for (const resource of CHECK_RESOURCES) {
      const effect = evaluate(rules, action, resource);
      if (effect === "deny") continue;
      const ownerFileTool =
        agent === "owner" &&
        (OWNER_FILE_TOOLS as readonly string[]).includes(action);
      if (effect === "allow" && ownerFileTool) continue;
      failures.push({ agent, action, resource, effect });
    }
  }
  // The owner's file tools are confined only by the external_directory
  // deny (C6 q06b); it is in the list above, so an allow there fails.

  for (const action of brokkActions(table)) {
    const effect = evaluate(rules, action, "*");
    const allowed = originAllows(table, agent, action);
    if (effect === "ask") failures.push({ agent, action, effect });
    else if (effect === "allow" && !allowed)
      failures.push({ agent, action, effect });
    else if (effect === "deny" && allowed)
      // The agent must allow exactly its origin's tools.
      failures.push({ agent, action, effect });
  }
  return failures;
}

/** Checks every agent. `rulesByAgent` holds the list for each agent id found. */
export function checkAgents(
  rulesByAgent: ReadonlyMap<string, readonly Rule[]>,
  table: OriginTools,
): CheckFailure[] {
  const failures: CheckFailure[] = [];
  for (const id of AGENT_IDS as readonly AgentId[]) {
    const rules = rulesByAgent.get(id);
    if (!rules) {
      failures.push({ agent: id, action: "agent_missing" });
      continue;
    }
    failures.push(...checkAgentRules(id, rules, table));
  }
  return failures;
}
