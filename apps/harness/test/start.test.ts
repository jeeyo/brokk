// The process's start: settings, the settings file it writes, and the exit
// code 78 when a changed rule fails the file part of the start-up check.
// These stop before OpenCode would be started, so they need no port.
import { readFile, readdir, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { opencodeEnv, prepareWorkDir } from "../src/harness.js";
import { run } from "../src/start.js";
import {
  changeRules,
  copyConfig,
  env,
  memoryLog,
  removeDir,
  tempDir,
} from "./helpers.js";

const cleanup: string[] = [];
afterEach(async () => {
  for (const d of cleanup.splice(0)) await removeDir(d);
});

async function setup() {
  const configDir = await copyConfig();
  const workDir = await tempDir("work");
  cleanup.push(configDir, workDir);
  return { configDir, workDir };
}

describe("settings", () => {
  it("stops with 64 naming a missing required setting", async () => {
    const log = memoryLog();
    const code = await run({ OPENCODE_PASSWORD: "x".repeat(20) }, { log });
    expect(code).toBe(64);
    expect(log.lines).toContainEqual({
      level: "error",
      event: "harness.config_invalid",
      "error.type": "BROKK_HARNESS_WORKSPACE_TOKEN",
    });
  });

  it("refuses a short workspace token", () => {
    expect(() =>
      loadConfig(env({ BROKK_HARNESS_WORKSPACE_TOKEN: "abcd" })),
    ).toThrow(/BROKK_HARNESS_WORKSPACE_TOKEN/);
  });

  it.each(["BROKK_MODEL_URL", "BROKK_MODEL_NAME"])("requires %s", (name) => {
    expect(() => loadConfig(env({ [name]: "" }))).toThrow(name);
  });

  it("uses the addendum's defaults", () => {
    const c = loadConfig(env({}));
    expect([c.modelContext, c.modelOutput]).toEqual([262144, 32768]);
    expect([c.workDir, c.opencodeHome]).toEqual(["/work", "/work/home"]);
    expect([c.opencodePort, c.workspacePort]).toEqual([4096, 8090]);
    expect(c.opencodeLogLevel).toBe("warn");
  });
});

describe("start", () => {
  it("writes the settings file with the values filled in and the five agents", async () => {
    const { configDir, workDir } = await setup();
    await mkdir(path.join(workDir, "left-from-before"));
    await writeFile(path.join(workDir, "old.txt"), "x");
    const config = loadConfig(
      env({
        BROKK_HARNESS_CONFIG_DIR: configDir,
        BROKK_HARNESS_WORK_DIR: workDir,
        BROKK_MODEL_NAME: "fake-model",
      }),
    );
    await prepareWorkDir(config, memoryLog());

    expect((await readdir(workDir)).sort()).toEqual([
      "home",
      "opencode.jsonc",
      "s",
    ]);
    expect((await stat(path.join(workDir, "s"))).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(workDir, "home"))).mode & 0o777).toBe(0o700);
    const settings = JSON.parse(
      await readFile(path.join(workDir, "opencode.jsonc"), "utf8"),
    );
    expect(settings.$schema).toBeUndefined();
    expect(settings.model).toBe("llama/qwen");
    expect(settings.compaction).toEqual({ auto: false });
    expect(settings.snapshots).toBe(false);
    const provider = settings.providers.llama;
    expect(provider.settings.baseURL).toBe("http://model.example.test:9091/v1");
    expect(provider.models.qwen.modelID).toBe("fake-model");
    expect(provider.models.qwen.limit).toEqual({
      context: 262144,
      output: 32768,
    });
    expect(provider.models.qwen.capabilities.reasoning).toEqual({
      supported: true,
      effort: ["medium"],
    });
    expect(provider.models.qwen.settings).toEqual({
      reasoningEffort: "medium",
    });
    // The checkpoint agent alone uses the same model at low effort.
    expect(provider.models["qwen-low"].modelID).toBe("fake-model");
    expect(provider.models["qwen-low"].settings).toEqual({
      reasoningEffort: "low",
    });
    expect(settings.agents.checkpoint.model).toBe("llama/qwen-low");
    expect(settings.agents.owner.model).toBeUndefined();
    expect(settings.mcp.servers.brokk).toEqual({
      type: "remote",
      url: "http://core.example.test:8081/mcp",
      oauth: false,
      codemode: false,
      headers: { "X-Run-Token": "none" },
    });
    expect(Object.keys(settings.agents).sort()).toEqual([
      "checkpoint",
      "handed-task",
      "owner",
      "timer",
      "trigger",
      "watch",
    ]);
    expect(JSON.stringify(settings)).not.toContain("<BROKK_");
  });

  it.each([
    ["timer", "shell"],
    ["owner", "edit"],
    ["trigger", "webfetch"],
    ["handed-task", "execute"],
    ["checkpoint", "zz_unknown_tool"],
    ["timer", "brokk_timer_create"],
  ])("exits 78 when %s is changed to allow %s", async (agent, action) => {
    const { configDir, workDir } = await setup();
    await changeRules(configDir, agent, (r) => [
      ...r,
      { action, resource: "*", effect: "allow" },
    ]);
    const log = memoryLog();
    const code = await run(
      env({
        BROKK_HARNESS_CONFIG_DIR: configDir,
        BROKK_HARNESS_WORK_DIR: workDir,
        // Never reached: the check fails before OpenCode starts.
        BROKK_HARNESS_OPENCODE_BIN: path.join(workDir, "no-such-opencode"),
      }),
      { log },
    );
    expect(code).toBe(78);
    expect(log.lines).toContainEqual({
      level: "error",
      event: "harness.start_check_failed",
      agent,
      "error.type": action,
      outcome: "allow",
    });
  });

  it("gives OpenCode only its own settings, no OTEL_* and no workspace token", () => {
    const config = loadConfig(env({}));
    const e = opencodeEnv(config, {
      PATH: "/bin",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://alloy.example.test:4318",
      OTEL_SERVICE_NAME: "x",
      BROKK_HARNESS_WORKSPACE_TOKEN: "secret",
    });
    expect(Object.keys(e).sort()).toEqual(
      [
        "HOME",
        "OPENCODE_LOG_LEVEL",
        "OPENCODE_PASSWORD",
        "PATH",
        "TMPDIR",
        "XDG_CACHE_HOME",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_STATE_HOME",
      ].sort(),
    );
    expect(e["HOME"]).toBe("/work/home");
    expect(e["TMPDIR"]).toBe("/tmp");
  });
});
