// The push for a bot's new message in its conversation. Called after the
// turn has committed; a failed push is logged and never fails the run or
// the tool that wrote the message. A muted bot sends none.

import { randomUUID } from "node:crypto";
import { getLogger, errorType } from "@brokk/telemetry";
import type { Q } from "../runs/sql.js";
import { messagePush } from "./messages.js";
import type { PushSender } from "./send.js";

const log = getLogger("push");

export async function pushBotMessage(
  sql: Q,
  sender: PushSender | undefined,
  botId: string,
  text: string,
): Promise<void> {
  if (!sender) return;
  try {
    const bot = await sql<
      { name: string; user_id: string; muted: boolean }[]
    >`select name, user_id, muted from bots where id = ${botId}`;
    const row = bot[0];
    if (!row || row.muted) return;
    await sender.sendToAll(
      messagePush({ botId, botName: row.name, text, messageId: randomUUID() }),
      row.user_id,
    );
  } catch (err) {
    log.warn("push.failed", {
      "push.kind": "message",
      "error.type": errorType(err),
    });
  }
}
