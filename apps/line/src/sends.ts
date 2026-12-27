// Sends approved messages, each proposal at most once.
//
// A sent message cannot be taken back, and LINEJS numbers every request
// anew, so LINE cannot tell a repeat from a second message. The ledger
// (sends.json) does: a proposal is written down before its message goes out
// and gets the message's id after. An entry without an id means nobody knows
// whether it was sent (a timeout, a restart), and it is never sent again.

import {
  IntegrationError,
  type ActionResponse,
  type LineMention,
} from "@brokk/integration-api";
import { errorType, getLogger } from "@brokk/telemetry";
import { SendError, type LineSession, type Sent } from "./line-client.js";
import type { StateFiles } from "./state.js";

const log = getLogger("sends");

/** The oldest entries beyond this many are dropped. */
export const LEDGER_MAX = 5000;

/** The ledger's value while a message's outcome is not known. */
const UNKNOWN = "";

export class Sender {
  /** Proposal id to message id, oldest first. */
  #entries: Map<string, string> | undefined;
  readonly #running = new Map<string, Promise<ActionResponse>>();
  #writes: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly state: Pick<StateFiles, "readSends" | "writeSends">,
    private readonly session: () => LineSession | undefined,
  ) {}

  /** A repeat while the first call is still sending gets that call's answer. */
  sendApproved(
    proposalId: string,
    chatId: string,
    text: string,
    allowPlain = false,
    mentions: readonly LineMention[] = [],
  ): Promise<ActionResponse> {
    let run = this.#running.get(proposalId);
    if (!run) {
      run = this.#send(proposalId, chatId, text, allowPlain, mentions).finally(
        () => this.#running.delete(proposalId),
      );
      this.#running.set(proposalId, run);
    }
    return run;
  }

  async #send(
    proposalId: string,
    chatId: string,
    text: string,
    allowPlain: boolean,
    mentions: readonly LineMention[],
  ): Promise<ActionResponse> {
    const entries = await this.#load();
    const had = entries.get(proposalId);
    if (had === UNKNOWN) throw new IntegrationError("unconfirmed");
    if (had !== undefined)
      return { outcome: "already_applied", item: { messageId: had } };
    const session = this.session();
    if (!session) throw new IntegrationError("not_logged_in");

    entries.set(proposalId, UNKNOWN);
    try {
      await this.#save(entries);
    } catch (err) {
      // Not written down, so not sent.
      entries.delete(proposalId);
      throw err;
    }
    let message: Sent;
    try {
      message = await session.sendText(chatId, text, allowPlain, mentions);
    } catch (err) {
      const sent = err instanceof SendError ? err.sent : "unknown";
      log.warn("line.send_failed", {
        outcome: sent,
        "error.type": err instanceof SendError ? err.causeType : errorType(err),
      });
      if (sent === "unknown") throw new IntegrationError("unconfirmed");
      entries.delete(proposalId);
      await this.#saveLate(entries);
      throw new IntegrationError(sent === "no" ? "upstream_unavailable" : sent);
    }
    entries.set(proposalId, message.messageId);
    await this.#saveLate(entries);
    log.info("line.message_sent", {
      outcome: message.encrypted ? "encrypted" : "plain",
    });
    return { outcome: "done", item: { ...message } };
  }

  async #load(): Promise<Map<string, string>> {
    if (this.#entries) return this.#entries;
    let read: Map<string, string>;
    try {
      read = await this.state.readSends();
    } catch (err) {
      // Without the ledger a repeat cannot be told apart: send nothing.
      log.error("line.send_ledger_unreadable", {
        "error.type": errorType(err),
      });
      throw new IntegrationError("unconfirmed");
    }
    return (this.#entries ??= read);
  }

  #save(entries: Map<string, string>): Promise<void> {
    for (const id of entries.keys()) {
      if (entries.size <= LEDGER_MAX) break;
      entries.delete(id);
    }
    const write = this.#writes.then(() => this.state.writeSends(entries));
    this.#writes = write.catch(() => undefined);
    return write;
  }

  /** After the send: the file still says "unknown" if this fails, which is safe. */
  async #saveLate(entries: Map<string, string>): Promise<void> {
    await this.#save(entries).catch((err: unknown) =>
      log.error("line.send_ledger_failed", { "error.type": errorType(err) }),
    );
  }
}
