// What each run origin may call (Phase 3 addendum, "What each origin may
// call", with Phase 4's memory tools, Phase 5's propose tool, Phase 6's
// view tools and Phase 7's sandbox tools).
// The tool server, the tool functions and the start-up test of the agent
// files are all checked against this table. `apps/harness/origin-tools.json`
// is a copy that a test compares with it.

import type { RunOrigin } from "../services.js";

export const ORIGINS: readonly RunOrigin[] = [
  "owner",
  "timer",
  "trigger",
  "handed_task",
  "watch",
];

/** Read tools are generated per granted read: `read_<integration>_<query>`. */
export const READ_TOOL_PATTERN = "read_*";
export const READ_TOOL_PREFIX = "read_";

/** Tools every origin may call, besides the read tools. */
export const OUTPUT_TOOLS = ["feed_post", "alert_raise"] as const;

/** Memory tools (Phase 4), for every origin. */
export const MEMORY_TOOLS = [
  "memory_search",
  "memory_read",
  "memory_write",
] as const;

/**
 * The tools that propose something outside brokk (Phase 5, and a LINE
 * message), for every origin: nothing happens until the owner approves.
 */
export const PROPOSE_TOOLS = [
  "propose_action",
  "line_send_chats",
  "line_send",
] as const;

/** The view tools (Phase 6), for every origin. */
export const VIEW_TOOLS = ["view_render", "view_image"] as const;

/**
 * The sandbox tools (Phase 7), for every origin. Each is offered only to a
 * bot holding its tool grant, and none when `sandbox` is off.
 */
export const SANDBOX_TOOLS = ["web_search", "web_fetch", "shell_run"] as const;

/** Tools only an owner conversation may call. */
export const OWNER_TOOLS = [
  "schedules_list",
  "timer_create",
  "timer_edit",
  "timer_delete",
  "trigger_create",
  "trigger_edit",
  "trigger_delete",
  "watch_create", // Phase 13
  "watch_edit",
  "watch_delete",
  "setting_change",
  "handoff_request",
  "shared_page_request", // Phase 4
  "instructions_change", // Phase 9
  "bot_rename", // Phase 9
  "integration_access", // Phase 9
] as const;

export type FixedTool =
  | (typeof OUTPUT_TOOLS)[number]
  | (typeof MEMORY_TOOLS)[number]
  | (typeof PROPOSE_TOOLS)[number]
  | (typeof VIEW_TOOLS)[number]
  | (typeof SANDBOX_TOOLS)[number]
  | (typeof OWNER_TOOLS)[number];

export const FIXED_TOOLS: readonly FixedTool[] = [
  ...OUTPUT_TOOLS,
  ...MEMORY_TOOLS,
  ...PROPOSE_TOOLS,
  ...VIEW_TOOLS,
  ...SANDBOX_TOOLS,
  ...OWNER_TOOLS,
];

/** What every origin may call besides its own extra tools. */
const EVERY_ORIGIN = [
  READ_TOOL_PATTERN,
  ...OUTPUT_TOOLS,
  ...MEMORY_TOOLS,
  ...PROPOSE_TOOLS,
  ...VIEW_TOOLS,
  ...SANDBOX_TOOLS,
] as const;

/** The table as data: per origin, the tool names and the read pattern it may call. */
export const ORIGIN_TOOLS: Readonly<Record<RunOrigin, readonly string[]>> = {
  owner: [...EVERY_ORIGIN, ...OWNER_TOOLS],
  timer: [...EVERY_ORIGIN],
  trigger: [...EVERY_ORIGIN],
  handed_task: [...EVERY_ORIGIN],
  watch: [...EVERY_ORIGIN],
};

/** The OpenCode agent id for each origin, plus the checkpoint agent. */
export const AGENT_FOR_ORIGIN: Readonly<Record<RunOrigin, string>> = {
  owner: "owner",
  timer: "timer",
  trigger: "trigger",
  handed_task: "handed-task",
  watch: "watch",
};
export const CHECKPOINT_AGENT = "checkpoint";

/** A token's mode on the tool server: a run's origin, or a checkpoint session (no tools). */
export type TokenMode = RunOrigin | "checkpoint";

export function isReadTool(tool: string): boolean {
  return tool.startsWith(READ_TOOL_PREFIX);
}

/** The origin check every tool makes first. */
export function originAllows(mode: TokenMode, tool: string): boolean {
  if (mode === "checkpoint") return false;
  if (isReadTool(tool)) return ORIGIN_TOOLS[mode].includes(READ_TOOL_PATTERN);
  return ORIGIN_TOOLS[mode].includes(tool);
}

/** The run priority by origin: 0 owner, 1 trigger, handed task and watch, 2 timer. */
export const PRIORITY: Readonly<Record<RunOrigin, number>> = {
  owner: 0,
  trigger: 1,
  handed_task: 1,
  watch: 1,
  timer: 2,
};

/** OpenCode offers MCP tools as `<server>_<tool>`; the server is `brokk`. */
export const OPENCODE_PREFIX = "brokk_";
export function openCodeName(tool: string): string {
  return `${OPENCODE_PREFIX}${tool}`;
}
