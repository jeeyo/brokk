// The owner reply streamed to the web chat (GET /api/runs/{id}/events,
// `text`), fed from two places for one attempt of a run:
//
//   * OpenCode's event stream (harness followText): each piece as the model
//     writes it. This is what makes the reply grow on screen; OpenCode's
//     message list has no text for a reply until it completes.
//   * the message list (harness currentText), read every second: a safety
//     net for a broken event stream, and for the end of the reply.
//
// Both go through one `sent` text, so a piece is sent once whichever path
// brings it, and the bus always holds the whole text so far for a page that
// subscribes late (events.ts).

import type { RunEventBus } from "./events.js";

export class ReplyStream {
  private sent = "";

  constructor(
    private readonly bus: RunEventBus,
    private readonly runId: string,
    /** Called once, when the first text is sent. */
    private readonly onFirst: () => void = () => {},
  ) {}

  /** The text sent so far. */
  get text(): string {
    return this.sent;
  }

  /** A piece from the event stream: it follows what was sent. */
  piece(text: string): void {
    if (text === "") return;
    if (this.sent === "") this.onFirst();
    this.sent += text;
    this.publish(text);
  }

  /**
   * The reply as the message list has it. Only what extends the text sent
   * is new; a shorter text (the open message before it completes) or one
   * that differs adds nothing, and the stored reply replaces it at `done`.
   */
  read(text: string): void {
    if (text.length <= this.sent.length || !text.startsWith(this.sent)) return;
    const added = text.slice(this.sent.length);
    if (this.sent === "") this.onFirst();
    this.sent = text;
    this.publish(added);
  }

  private publish(added: string): void {
    // The whole text first, then the change, in one tick: a page that
    // subscribes later starts from the whole text (events.ts).
    this.bus.setText(this.runId, this.sent);
    this.bus.emit(this.runId, { type: "text", text: added });
  }
}
