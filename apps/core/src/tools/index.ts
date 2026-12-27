// Every brokk tool offered over MCP: Phase 3's, Phase 4's memory tools and
// Phase 5's propose tool, Phase 6's view tools and Phase 7's sandbox tools.

import type { RunsContext } from "../runs/context.js";
import { readTools } from "./integration-read.js";
import { lineSendTools } from "./line-send.js";
import { memoryTools } from "./memory.js";
import { webFetch, webSearch } from "./browser.js";
import { alertRaise, feedPost } from "./output-tools.js";
import { proposeTools } from "./propose.js";
import { viewRender } from "./render-view.js";
import { REQUEST_TOOLS } from "./request-tools.js";
import { shellRun } from "./shell.js";
import { viewImage } from "./view-image.js";
import type { ToolDef } from "./types.js";

export function allTools(ctx: Pick<RunsContext, "integrations">): ToolDef[] {
  return [
    ...readTools(ctx),
    feedPost,
    alertRaise,
    ...REQUEST_TOOLS,
    ...memoryTools(ctx),
    ...proposeTools(ctx),
    ...lineSendTools(ctx),
    viewRender,
    viewImage,
    // Phase 7: offered only with `sandbox` on and the bot's tool grant.
    webSearch,
    webFetch,
    shellRun,
  ];
}
