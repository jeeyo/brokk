// ReplyStream: the event stream's pieces and the message list's reads make
// one text, each piece sent once.

import { describe, expect, it } from "vitest";
import type { RunEvent } from "../services.js";
import { RunEventBus } from "./events.js";
import { ReplyStream } from "./reply-stream.js";

const RUN = "33333333-3333-4333-8333-333333333333";

function setup() {
  const bus = new RunEventBus();
  const sent: string[] = [];
  bus.on(RUN, (e: RunEvent) => {
    if (e.type === "text") sent.push(e.text);
  });
  return { bus, sent, reply: new ReplyStream(bus, RUN) };
}

describe("ReplyStream", () => {
  it("sends each piece from the event stream as it comes, and keeps the whole text", () => {
    const { bus, sent, reply } = setup();
    reply.piece("Booking ");
    expect(bus.textOf(RUN)).toBe("Booking ");
    reply.piece("a table.");
    expect(sent).toEqual(["Booking ", "a table."]);
    expect(reply.text).toBe("Booking a table.");
    expect(bus.textOf(RUN)).toBe("Booking a table.");
  });

  it("adds nothing from the message list while the reply is open (no text yet)", () => {
    const { sent, reply } = setup();
    reply.piece("Booking ");
    reply.read("");
    reply.read("Booking ");
    expect(sent).toEqual(["Booking "]);
  });

  it("sends only what the message list adds past the pieces, at the end", () => {
    const { sent, reply } = setup();
    reply.piece("Booking ");
    // The event stream dropped the last piece; the completed reply has it.
    reply.read("Booking a table.");
    expect(sent).toEqual(["Booking ", "a table."]);
    // Read again: nothing new.
    reply.read("Booking a table.");
    expect(sent).toEqual(["Booking ", "a table."]);
  });

  it("streams from the message list alone when the event stream is down", () => {
    const { sent, reply } = setup();
    reply.read("Hel");
    reply.read("Hello");
    expect(sent).toEqual(["Hel", "lo"]);
  });

  it("ignores a message-list text that does not continue what was sent", () => {
    const { bus, sent, reply } = setup();
    reply.piece("Booking a table");
    reply.read("Something else entirely, and longer");
    expect(sent).toEqual(["Booking a table"]);
    expect(bus.textOf(RUN)).toBe("Booking a table");
  });

  it("sends no empty piece", () => {
    const { sent, reply } = setup();
    reply.piece("");
    expect(sent).toEqual([]);
  });

  it("tells once that the first text was sent, whichever path brings it", () => {
    for (const path of ["piece", "read"] as const) {
      let first = 0;
      const reply = new ReplyStream(new RunEventBus(), RUN, () => first++);
      reply[path]("");
      expect(first).toBe(0);
      reply[path]("Booking");
      reply.piece(" a table.");
      expect(first).toBe(1);
    }
  });
});
