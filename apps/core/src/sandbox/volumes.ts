// A bot's volume claim over its life (Phase 7 addendum, "Volumes"):
// created when the bot first holds `browser` or `shell` with `sandbox` on
// (the grant change, the seed for `digester`, and before every start);
// deleted when the bot is deleted, after its sandbox is killed. Removing a
// tool grant keeps the claim; "Delete sandbox disk" removes it.

import { errorType, getLogger } from "@brokk/telemetry";
import type { SandboxManager } from "./manager.js";
import { holdsSandboxGrant } from "./state.js";

const log = getLogger("sandbox");

/** After a bot's tool grants changed (or at the seed): its row and claim, when it holds a sandbox grant. A failed claim create is made again before the next start. */
export async function claimForGrants(
  manager: SandboxManager,
  botId: string,
  toolGrants: readonly string[],
): Promise<void> {
  if (!holdsSandboxGrant(toolGrants)) return;
  try {
    await manager.ensureClaim(botId);
  } catch (err) {
    log.warn("sandbox.claim_create_failed", {
      "bot.id": botId,
      "error.type": errorType(err),
    });
  }
}

/** Before a bot's rows are deleted: stop its sandbox, then delete its claim (retried by the sweep if it fails). */
export async function removeForBot(
  manager: SandboxManager,
  botId: string,
): Promise<void> {
  await manager.stop(botId, "bot_deleted");
  await manager.deleteClaim(botId, true);
}
