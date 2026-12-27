// Run a command in the bot's sandbox (Phase 7 addendum, "Tools"), for bots
// granted `shell`. The command runs as user `desktop` in
// /home/desktop/data/files under `bash -lc`, inside `timeout -k 5`, with the
// split proxy in its environment (the helper does this). A non-zero exit is
// a result, not an error.

import { callSandbox, cut } from "../sandbox/tool-call.js";
import { EXEC_MARGIN_SECONDS } from "./browser.js";
import { ToolError, type ToolDef } from "./types.js";

export const COMMAND_MAX = 4000;
export const SHELL_TIMEOUT_DEFAULT = 60;
export const SHELL_TIMEOUT_MAX = 300;

export const shellRun: ToolDef = {
  name: "shell_run",
  description:
    "Run a bash command in your sandbox, in your files directory. Returns exitCode, stdout, stderr and timedOut. timeoutSeconds 1 to 300, default 60. Answers sandbox_not_ready while the sandbox starts; then stop, the run is started again when it is ready.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", minLength: 1, maxLength: COMMAND_MAX },
      timeoutSeconds: {
        type: "integer",
        minimum: 1,
        maximum: SHELL_TIMEOUT_MAX,
      },
    },
    required: ["command"],
    additionalProperties: false,
  },
  toolGrant: "shell",
  outsideTransaction: true,
  async run(args, call) {
    for (const k of Object.keys(args))
      if (k !== "command" && k !== "timeoutSeconds")
        throw new ToolError("bad_input", k);
    const command = args["command"];
    if (
      typeof command !== "string" ||
      command.length < 1 ||
      command.length > COMMAND_MAX
    )
      throw new ToolError("bad_input", "command");
    const t = args["timeoutSeconds"] ?? SHELL_TIMEOUT_DEFAULT;
    if (
      typeof t !== "number" ||
      !Number.isInteger(t) ||
      t < 1 ||
      t > SHELL_TIMEOUT_MAX
    )
      throw new ToolError("bad_input", "timeoutSeconds");
    const m = call.ctx.sandbox;
    if (!m) throw new ToolError("not_granted");
    const max = m.config.shellOutputMaxChars;
    const r = await callSandbox(
      call,
      "shell",
      { command, timeoutSeconds: t, maxChars: max },
      (t + EXEC_MARGIN_SECONDS) * 1000,
    );
    return {
      items: [
        {
          exitCode: typeof r["exitCode"] === "number" ? r["exitCode"] : null,
          stdout: cut(r["stdout"], max),
          stderr: cut(r["stderr"], max),
          timedOut: r["timedOut"] === true,
        },
      ],
    };
  },
};
