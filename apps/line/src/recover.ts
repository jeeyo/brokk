// Recovery after a reconnect (addendum, "Recovery after a reconnect";
// finding L12). Which way works is check C1's result, set by
// BROKK_LINE_RECOVER:
//
// *   replay (default): restarting the stream from the saved sync position
//     replays what was missed. That is the listener's prepare() and
//     sync.json; nothing happens here.
// *   history: once after each successful start, before the heartbeat
//     begins, read the recent history of every chat whose last message id
//     changed since the saved list (recover.json: chat id to last message
//     id, no text) and insert it. Inserting a message already stored is
//     ignored by the database. The first start only saves the list.
// *   off: nothing.
//
// Messages found this way are stored after any coverage mark with an old
// sent_at, which is how the coverage stamp finds late arrivals.

import { errorType, getLogger } from "@brokk/telemetry";
import type { LineSession } from "./line-client.js";
import type { Listener } from "./listener.js";
import type { RecoverMode } from "./settings.js";
import type { StateFiles } from "./state.js";

const log = getLogger("recover");

/** Messages read per changed chat. */
export const HISTORY_COUNT = 50;

export async function recover(
  mode: RecoverMode,
  deps: { session: LineSession; listener: Listener; state: StateFiles },
): Promise<number> {
  if (mode !== "history") return 0;
  const { session, listener, state } = deps;
  let recovered = 0;
  try {
    const saved = await state.readRecover();
    const boxes = await session.messageBoxes();
    const next: Record<string, string> = {};
    for (const box of boxes) {
      next[box.chatId] = box.lastMessageId;
      if (!saved) continue;
      if (saved[box.chatId] === box.lastMessageId) continue;
      const messages = await session.previousMessages(box, HISTORY_COUNT);
      for (const raw of messages) {
        await listener.handle({ type: "RECEIVE_MESSAGE", message: raw });
        recovered++;
      }
    }
    // Saved only once what was read is stored.
    await listener.idle();
    await state.writeRecover(next);
    log.info("line.recovered", { count: recovered });
  } catch (err) {
    log.warn("line.recover_failed", { "error.type": errorType(err) });
  }
  return recovered;
}

/**
 * Check-in mode: saves each chat's last message id after a check-in that
 * got everything by sync, so a later check-in that LINE answers with a
 * full sync reads from history only the chats that changed since.
 */
export async function rememberBoxes(deps: {
  session: LineSession;
  state: StateFiles;
}): Promise<void> {
  try {
    const next: Record<string, string> = {};
    for (const box of await deps.session.messageBoxes())
      next[box.chatId] = box.lastMessageId;
    await deps.state.writeRecover(next);
  } catch (err) {
    log.warn("line.remember_failed", { "error.type": errorType(err) });
  }
}
