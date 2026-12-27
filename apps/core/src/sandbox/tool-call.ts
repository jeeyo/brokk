// How a sandbox tool reaches the bot's sandbox (Phase 7 addendum, "Tools"
// and "Runs that wait for a sandbox"). Shared by tools/browser.ts and
// tools/shell.ts.
//
// 1. Ready and not in view: the helper runs, `touch` before and after, and
//    the call counts as in progress for the idle stop.
// 2. Otherwise `sandbox_not_ready` at once; unless the view is open the
//    sandbox is started (cause `run`), and the run is marked so the worker
//    sets it aside.

import { errorType, getLogger } from "@brokk/telemetry";
import {
  ToolError,
  type ToolCall,
  type ToolErrorCode,
} from "../tools/types.js";
import { helperCommand } from "./backend.js";
import { deliverPending } from "./files.js";
import { deliverSkills } from "./skill-delivery.js";
import { skills } from "../skills/catalog.js";

const log = getLogger("sandbox");

/** The error codes the helper may print; anything else is `sandbox_error`. */
const HELPER_ERRORS: readonly ToolErrorCode[] = [
  "navigation_failed",
  "bad_url",
  "timeout",
  "sandbox_error",
];

/** The helper's one JSON line: the last non-empty line of its output. */
export function helperResult(stdout: string): Record<string, unknown> {
  const line = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  if (!line) throw new ToolError("sandbox_error");
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new ToolError("sandbox_error");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new ToolError("sandbox_error");
  const r = parsed as Record<string, unknown>;
  if (typeof r["error"] === "string") {
    const code = r["error"] as ToolErrorCode;
    throw new ToolError(HELPER_ERRORS.includes(code) ? code : "sandbox_error");
  }
  return r;
}

export async function callSandbox(
  call: ToolCall,
  command: "fetch" | "shell",
  input: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const m = call.ctx.sandbox;
  if (!m) throw new ToolError("not_granted");
  const botId = call.run.botId;
  const t = await m.target(botId);
  if (!t.ready) {
    if (!t.inView) {
      void m.ensureStarted(botId, "run").catch((err: unknown) => {
        log.warn("sandbox.start_failed", {
          "bot.id": botId,
          "error.type": errorType(err),
        });
      });
    }
    call.ctx.bus.markSandboxWait(call.run.runId);
    throw new ToolError("sandbox_not_ready");
  }
  m.beginUse(botId);
  try {
    await m.touch(botId);
    // Files the owner attached since the last command arrive first.
    await deliverPending(
      call.ctx.sql,
      (id, c, ms) => m.exec(id, c, ms),
      botId,
      t.backendId,
    ).catch(() => 0);
    // So are the skills it holds (once per sandbox, again when changed).
    await deliverSkills(
      call.ctx.sql,
      (id, c, ms) => m.exec(id, c, ms),
      botId,
      t.backendId,
      skills(),
    ).catch(() => 0);
    let r;
    try {
      r = await m.exec(t.backendId, helperCommand(command, input), timeoutMs);
    } catch {
      throw new ToolError("sandbox_error");
    }
    if (r.timedOut) throw new ToolError("timeout");
    return helperResult(r.stdout);
  } finally {
    m.endUse(botId);
    await m.touch(botId).catch(() => {});
  }
}

/** Cuts text at `max` characters with "[cut]". */
export function cut(text: unknown, max: number): string {
  const s = typeof text === "string" ? text : "";
  return s.length > max ? `${s.slice(0, max)}[cut]` : s;
}
