// brokk-harness's settings, from the environment. A missing or invalid
// required setting stops the process at start, naming it.
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface HarnessConfig {
  modelUrl: string;
  modelName: string;
  modelContext: number;
  modelOutput: number;
  toolServerUrl: string;
  opencodePassword: string;
  workspaceToken: string;
  workDir: string;
  opencodeHome: string;
  opencodePort: number;
  workspacePort: number;
  opencodeLogLevel: string;
  /** Holds opencode.jsonc, agents/ and origin-tools.json. */
  configDir: string;
  opencodeBin: string;
  host: string;
}

export class ConfigError extends Error {
  constructor(readonly setting: string) {
    super(`setting ${setting} is missing or invalid`);
    this.name = "ConfigError";
  }
}

/** apps/harness, found from this file (src/ or dist/). */
export const DEFAULT_CONFIG_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const HEX_32 = /^[0-9a-fA-F]{64,}$/;
const LOG_LEVELS = ["debug", "info", "warn", "error"];

export function loadConfig(env: NodeJS.ProcessEnv): HarnessConfig {
  const text = (name: string, fallback?: string): string => {
    const value = env[name]?.trim();
    if (value) return value;
    if (fallback !== undefined) return fallback;
    throw new ConfigError(name);
  };
  const int = (name: string, fallback: number, min = 1, max = 2 ** 31) => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new ConfigError(name);
    return n;
  };
  const url = (name: string, fallback?: string): string => {
    const value = text(name, fallback);
    try {
      const u = new URL(value);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
    } catch {
      throw new ConfigError(name);
    }
    return value;
  };
  const absolute = (name: string, fallback: string): string => {
    const value = text(name, fallback);
    if (!path.isAbsolute(value)) throw new ConfigError(name);
    return path.resolve(value);
  };

  const workDir = absolute("BROKK_HARNESS_WORK_DIR", "/work");
  const workspaceToken = text("BROKK_HARNESS_WORKSPACE_TOKEN");
  if (!HEX_32.test(workspaceToken))
    throw new ConfigError("BROKK_HARNESS_WORKSPACE_TOKEN");
  const opencodeLogLevel = text("OPENCODE_LOG_LEVEL", "warn").toLowerCase();
  if (!LOG_LEVELS.includes(opencodeLogLevel))
    throw new ConfigError("OPENCODE_LOG_LEVEL");

  const config: HarnessConfig = {
    modelUrl: url("BROKK_MODEL_URL"),
    modelName: text("BROKK_MODEL_NAME"),
    modelContext: int("BROKK_MODEL_CONTEXT", 262144),
    modelOutput: int("BROKK_MODEL_OUTPUT", 32768),
    toolServerUrl: url("BROKK_TOOL_SERVER_URL"),
    opencodePassword: text("OPENCODE_PASSWORD"),
    workspaceToken,
    workDir,
    opencodeHome: absolute(
      "BROKK_HARNESS_OPENCODE_HOME",
      path.join(workDir, "home"),
    ),
    opencodePort: int("BROKK_HARNESS_OPENCODE_PORT", 4096, 1, 65535),
    workspacePort: int("BROKK_HARNESS_WORKSPACE_PORT", 8090, 0, 65535),
    opencodeLogLevel,
    configDir: absolute("BROKK_HARNESS_CONFIG_DIR", DEFAULT_CONFIG_DIR),
    opencodeBin: text("BROKK_HARNESS_OPENCODE_BIN", "opencode"),
    host: text("BROKK_HARNESS_HOST", "0.0.0.0"),
  };
  if (config.opencodePassword.length < 16)
    throw new ConfigError("OPENCODE_PASSWORD");
  if (config.modelOutput >= config.modelContext)
    throw new ConfigError("BROKK_MODEL_OUTPUT");
  return config;
}
