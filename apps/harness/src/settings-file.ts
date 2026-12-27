// Reads the shipped settings template, agent files and origin table, and
// builds the settings file OpenCode reads from the work directory.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HarnessConfig } from "./config.js";
import { parseJsonc } from "./jsonc.js";
import { parseRules, type Rule } from "./rules.js";

export const AGENT_IDS = [
  "owner",
  "timer",
  "trigger",
  "handed-task",
  "watch",
  "checkpoint",
] as const;
export type AgentId = (typeof AGENT_IDS)[number];

/** The agent each run origin's session is created with. */
export const AGENT_FOR_ORIGIN = {
  owner: "owner",
  timer: "timer",
  trigger: "trigger",
  handed_task: "handed-task",
  watch: "watch",
} as const;

export const SETTINGS_FILE_NAME = "opencode.jsonc";

export interface AgentFile {
  id: AgentId;
  description: string;
  mode: "primary";
  /** `provider/model` from the settings file; the default model when unset. */
  model?: string;
  system: string;
  permissions: Rule[];
}

export interface OriginTools {
  version: 1;
  toolPrefix: string;
  readPattern: string;
  /** brokk tool names (or patterns) per run origin. */
  origins: Record<string, string[]>;
  /** Agent id to the origin whose tools it may allow; null for none. */
  agents: Record<string, string | null>;
}

export async function loadAgentFile(
  configDir: string,
  id: AgentId,
): Promise<AgentFile> {
  const file = path.join(configDir, "agents", `${id}.jsonc`);
  const raw = parseJsonc(await readFile(file, "utf8")) as Record<
    string,
    unknown
  >;
  const where = `agents/${id}.jsonc`;
  if (typeof raw !== "object" || raw === null)
    throw new Error(`${where}: not an object`);
  if (raw["mode"] !== "primary")
    throw new Error(`${where}: mode must be "primary"`);
  if (
    typeof raw["system"] !== "string" ||
    typeof raw["description"] !== "string"
  )
    throw new Error(`${where}: description and system must be text`);
  if (!raw["system"].trimEnd().endsWith(`[brokk-agent:${id}]`))
    throw new Error(`${where}: system must end with [brokk-agent:${id}]`);
  const model = raw["model"];
  if (model !== undefined && typeof model !== "string")
    throw new Error(`${where}: model must be text`);
  const extra = Object.keys(raw).filter(
    (k) =>
      !["description", "mode", "model", "system", "permissions"].includes(k),
  );
  if (extra.length) throw new Error(`${where}: unknown key ${extra[0]}`);
  return {
    id,
    description: raw["description"],
    mode: "primary",
    ...(model !== undefined ? { model } : {}),
    system: raw["system"],
    permissions: parseRules(raw["permissions"], where),
  };
}

export async function loadAgentFiles(configDir: string): Promise<AgentFile[]> {
  return Promise.all(AGENT_IDS.map((id) => loadAgentFile(configDir, id)));
}

export async function loadOriginTools(configDir: string): Promise<OriginTools> {
  const raw = JSON.parse(
    await readFile(path.join(configDir, "origin-tools.json"), "utf8"),
  ) as OriginTools;
  if (
    raw.version !== 1 ||
    typeof raw.toolPrefix !== "string" ||
    typeof raw.origins !== "object" ||
    typeof raw.agents !== "object"
  ) {
    throw new Error("origin-tools.json: unexpected shape");
  }
  for (const id of AGENT_IDS) {
    const origin = raw.agents[id];
    if (origin === undefined)
      throw new Error(`origin-tools.json: agent ${id} missing`);
    if (origin !== null && !Array.isArray(raw.origins[origin]))
      throw new Error(`origin-tools.json: origin ${origin} missing`);
  }
  return raw;
}

/** The settings object written to the work directory. */
export async function buildSettings(
  config: HarnessConfig,
  agents: readonly AgentFile[],
): Promise<Record<string, unknown>> {
  const template = await readFile(
    path.join(config.configDir, SETTINGS_FILE_NAME),
    "utf8",
  );
  const values: Record<string, string | number> = {
    "<BROKK_MODEL_URL>": config.modelUrl,
    "<BROKK_MODEL_NAME>": config.modelName,
    "<BROKK_MODEL_CONTEXT>": config.modelContext,
    "<BROKK_MODEL_OUTPUT>": config.modelOutput,
    "<BROKK_TOOL_SERVER_URL>": config.toolServerUrl,
  };
  const used = new Set<string>();
  const fill = (value: unknown): unknown => {
    if (typeof value === "string" && value in values) {
      used.add(value);
      return values[value];
    }
    if (Array.isArray(value)) return value.map(fill);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, fill(v)]),
      );
    }
    return value;
  };
  const settings = fill(parseJsonc(template)) as Record<string, unknown>;
  const missing = Object.keys(values).filter((k) => !used.has(k));
  if (missing.length)
    throw new Error(`${SETTINGS_FILE_NAME}: placeholder ${missing[0]} missing`);
  if ("agents" in settings || "$schema" in settings)
    throw new Error(
      `${SETTINGS_FILE_NAME}: must hold no agents and no $schema`,
    );
  settings["agents"] = Object.fromEntries(
    agents.map((a) => [
      a.id,
      {
        description: a.description,
        mode: a.mode,
        ...(a.model !== undefined ? { model: a.model } : {}),
        system: a.system,
        permissions: a.permissions,
      },
    ]),
  );
  return settings;
}

/** Writes the settings file, mode 600. Returns its path. */
export async function writeSettings(
  workDir: string,
  settings: Record<string, unknown>,
): Promise<string> {
  const file = path.join(workDir, SETTINGS_FILE_NAME);
  await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, {
    mode: 0o600,
  });
  return file;
}
