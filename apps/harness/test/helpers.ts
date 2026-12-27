// Shared test helpers: a temporary copy of the harness's shipped files, so a
// test can change a rule without touching the real ones.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessLog } from "../src/log.js";
import { parseJsonc } from "../src/jsonc.js";
import type { Rule } from "../src/rules.js";

export const HARNESS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const TOKEN = "ab".repeat(32);
export const PASSWORD = "cd".repeat(16);

export async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), `brokk-harness-${prefix}-`));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** A copy of opencode.jsonc, agents/ and origin-tools.json in a new directory. */
export async function copyConfig(): Promise<string> {
  const dir = await tempDir("config");
  await cp(path.join(HARNESS_DIR, "agents"), path.join(dir, "agents"), {
    recursive: true,
  });
  for (const f of ["opencode.jsonc", "origin-tools.json"]) {
    await cp(path.join(HARNESS_DIR, f), path.join(dir, f));
  }
  return dir;
}

/** Changes one agent file's permission list in a copied config directory. */
export async function changeRules(
  configDir: string,
  agent: string,
  change: (rules: Rule[]) => Rule[],
): Promise<void> {
  const file = path.join(configDir, "agents", `${agent}.jsonc`);
  const obj = parseJsonc(await readFile(file, "utf8")) as {
    permissions: Rule[];
  };
  obj.permissions = change(obj.permissions);
  await writeFile(file, JSON.stringify(obj, null, 2));
}

/** A log that keeps its lines for the test to read. */
export function memoryLog(): HarnessLog & { lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  const log = ((level, event, fields) => {
    lines.push({ level, event, ...fields });
  }) as HarnessLog & { lines: Record<string, unknown>[] };
  log.lines = lines;
  return log;
}

export function env(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return {
    BROKK_TOOL_SERVER_URL: "http://core.example.test:8081/mcp",
    BROKK_MODEL_URL: "http://model.example.test:9091/v1",
    BROKK_MODEL_NAME: "fake-model",
    OPENCODE_PASSWORD: PASSWORD,
    BROKK_HARNESS_WORKSPACE_TOKEN: TOKEN,
    ...overrides,
  };
}
