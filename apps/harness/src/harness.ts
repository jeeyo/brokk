// Starts brokk-harness: the steps of the addendum's "How OpenCode is
// started", 1 to 8. start.ts runs it as the process; tests call it directly.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readdir, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { OpenCode } from "@opencode/client";
import { StartCheckError, checkAgents, type CheckFailure } from "./check.js";
import type { HarnessConfig } from "./config.js";
import { log as defaultLog, type HarnessLog } from "./log.js";
import { parseRules, type Rule } from "./rules.js";
import {
  AGENT_IDS,
  buildSettings,
  loadAgentFiles,
  loadOriginTools,
  writeSettings,
  type AgentFile,
  type OriginTools,
} from "./settings-file.js";
import { createWorkspace } from "./workspace.js";

export const START_CHECK_EXIT_CODE = 78;
export const CONFIG_EXIT_CODE = 64;
export const SESSIONS_DIR_NAME = "s";
export const PROBE_DIR_NAME = "_probe";

export interface RunningHarness {
  opencodeUrl: string;
  workspaceUrl: string;
  /** Resolves with OpenCode's exit code when it exits. */
  exited: Promise<number>;
  /** Stops the workspace endpoint and OpenCode. */
  close(): Promise<void>;
}

export interface StartOptions {
  log?: HarnessLog;
  /** Wait for OpenCode's HTTP (default 10 s). */
  opencodeStartMs?: number;
  /** Wait for the agents in the probe directory (default 5 s). */
  agentsLoadMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Logs each failure and throws StartCheckError when there is any. */
function report(failures: CheckFailure[], log: HarnessLog): void {
  for (const f of failures) {
    log("error", "harness.start_check_failed", {
      agent: f.agent,
      "error.type": f.action,
      ...(f.effect ? { outcome: f.effect } : {}),
    });
  }
  if (failures.length) throw new StartCheckError(failures);
}

/** The file part of the start-up check. Throws StartCheckError. */
export function checkFiles(
  agents: readonly AgentFile[],
  table: OriginTools,
  log: HarnessLog = defaultLog,
): void {
  report(
    checkAgents(new Map(agents.map((a) => [a.id, a.permissions])), table),
    log,
  );
}

/** Steps 2 to 4: clears the work directory, writes the settings file, checks the files. */
export async function prepareWorkDir(
  config: HarnessConfig,
  log: HarnessLog = defaultLog,
): Promise<{ agents: AgentFile[]; table: OriginTools }> {
  const agents = await loadAgentFiles(config.configDir);
  const table = await loadOriginTools(config.configDir);
  // The work directory is a mounted emptyDir: empty it rather than remove it.
  await mkdir(config.workDir, { recursive: true, mode: 0o700 });
  for (const name of await readdir(config.workDir)) {
    await rm(path.join(config.workDir, name), { recursive: true, force: true });
  }
  await mkdir(config.opencodeHome, { recursive: true, mode: 0o700 });
  await mkdir(path.join(config.workDir, SESSIONS_DIR_NAME), { mode: 0o700 });
  await writeSettings(config.workDir, await buildSettings(config, agents));
  checkFiles(agents, table, log);
  return { agents, table };
}

/** The environment OpenCode gets: only what C6's rig gave it. */
export function opencodeEnv(
  config: HarnessConfig,
  parent: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const home = config.opencodeHome;
  const env: NodeJS.ProcessEnv = {
    PATH: parent["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    TMPDIR: "/tmp",
    OPENCODE_PASSWORD: config.opencodePassword,
    OPENCODE_LOG_LEVEL: config.opencodeLogLevel,
  };
  // Built from nothing, so no OTEL_* variable (and no workspace token)
  // reaches OpenCode: its own exporter stays off.
  return env;
}

function localUrl(host: string, port: number): string {
  const h = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return `http://${h.includes(":") ? `[${h}]` : h}:${port}`;
}

/** Any HTTP answer (401 included) means OpenCode is up. */
async function answers(url: string, timeoutMs = 2000): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return true;
  } catch {
    return false;
  }
}

function makeClient(config: HarnessConfig, baseUrl: string) {
  return OpenCode.make({
    baseUrl,
    headers: {
      authorization:
        "Basic " +
        Buffer.from(`opencode:${config.opencodePassword}`).toString("base64"),
    },
  });
}

/** Step 7: the API part of the start-up check, on `agent.get`'s effective rules. */
export async function checkApi(
  config: HarnessConfig,
  baseUrl: string,
  table: OriginTools,
  log: HarnessLog,
  waitMs = 5000,
): Promise<void> {
  const client = makeClient(config, baseUrl);
  const probe = path.join(config.workDir, SESSIONS_DIR_NAME, PROBE_DIR_NAME);
  await mkdir(probe, { recursive: true, mode: 0o700 });
  try {
    const location = { directory: probe };
    const deadline = Date.now() + waitMs;
    let ids = new Set<string>();
    for (;;) {
      const listed = await client.agent.list({ location });
      ids = new Set(listed.data.map((a: { id: string }) => a.id));
      if (AGENT_IDS.every((id) => ids.has(id)) || Date.now() >= deadline) break;
      await sleep(250);
    }
    const rules = new Map<string, Rule[]>();
    for (const id of AGENT_IDS) {
      if (!ids.has(id)) continue;
      const info = await client.agent.get({ agentID: id, location });
      rules.set(
        id,
        parseRules(
          (info.data as { permissions?: unknown }).permissions,
          `agent.get ${id}`,
        ),
      );
    }
    report(checkAgents(rules, table), log);
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

function waitExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    child.once("exit", (code, signal) =>
      resolve(code ?? (signal ? 128 + 15 : 1)),
    );
    child.once("error", () => resolve(127));
  });
}

export async function startHarness(
  config: HarnessConfig,
  options: StartOptions = {},
): Promise<RunningHarness> {
  const log = options.log ?? defaultLog;
  const { table } = await prepareWorkDir(config, log);

  const child = spawn(
    config.opencodeBin,
    ["serve", "--port", String(config.opencodePort), "--hostname", config.host],
    {
      cwd: config.workDir,
      env: opencodeEnv(config),
      // OpenCode's output goes to the pod's output unchanged (C6 q12: it
      // holds no prompt, tool or reply text).
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  let spawnFailed = false;
  child.once("error", () => {
    spawnFailed = true;
  });
  const exited = waitExit(child);
  let stopped = false;
  const stopChild = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(timer);
    }
  };

  const opencodeUrl = localUrl(config.host, config.opencodePort);
  let server: Server | undefined;
  try {
    const startDeadline = Date.now() + (options.opencodeStartMs ?? 10_000);
    let up = false;
    while (!up && Date.now() < startDeadline) {
      if (child.exitCode !== null || spawnFailed) break;
      up = await answers(opencodeUrl, 500);
      if (!up) await sleep(100);
    }
    if (!up) {
      log("error", "harness.opencode_not_started", {
        "error.type": spawnFailed
          ? "spawn_failed"
          : child.exitCode === null
            ? "timeout"
            : "exited",
      });
      throw new Error("OpenCode did not answer");
    }

    await checkApi(config, opencodeUrl, table, log, options.agentsLoadMs);

    const workspace = createWorkspace({
      sessionsDir: path.join(config.workDir, SESSIONS_DIR_NAME),
      token: config.workspaceToken,
      opencodeUp: () => answers(opencodeUrl),
      log,
    });
    const srv = createServer(workspace.listener);
    server = srv;
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(config.workspacePort, config.host, () => resolve());
    });
  } catch (e) {
    stopped = true;
    await stopChild();
    throw e;
  }

  const port = (server.address() as AddressInfo).port;
  log("info", "harness.ready");
  const srv = server;
  return {
    opencodeUrl,
    workspaceUrl: localUrl(config.host, port),
    exited,
    async close() {
      if (stopped) return;
      stopped = true;
      srv.closeAllConnections();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await stopChild();
    },
  };
}
