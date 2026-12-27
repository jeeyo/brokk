// The harness client's message helpers, without OpenCode.

import { describe, expect, it } from "vitest";
import { idsAfterLastText, outputSince, replyText } from "./client.js";

const user = (text: string) => ({ type: "user", text });
const assistant = (...parts: { type: string; text?: string }[]) => ({
  type: "assistant",
  content: parts,
});
const text = (t: string) => ({ type: "text", text: t });

describe("replyText", () => {
  it("leaves out the imported bot turns before the latest prompt", () => {
    // As importSession writes them, then the prompt and the new reply.
    const messages = [
      user("Summary of the earlier part of this conversation: ..."),
      user("What time is dinner?"),
      assistant(text("Dinner is at seven.")),
      user("And lunch?"),
      assistant(text("Lunch is at noon.")),
      user("Book a table for dinner"),
      assistant(text("Booking ")),
      assistant({ type: "tool", text: "ignored" }, text("now.")),
    ];
    expect(replyText(messages)).toBe("Booking now.");
  });

  it("keeps reading past OpenCode's own messages in the middle of the reply", () => {
    const messages = [
      user("Hi"),
      assistant(text("Hello!")),
      user("Check the shop"),
      assistant(text("Opening the page. ")),
      { type: "synthetic", text: "tool output was long" },
      { type: "system", text: "reminder" },
      { type: "idle" },
      assistant(text("It opens at nine.")),
    ];
    expect(replyText(messages)).toBe("Opening the page. It opens at nine.");
  });

  it("is empty between the prompt and the first reply text", () => {
    const messages = [
      user("Hi"),
      assistant(text("Hello!")),
      user("Book a table"),
    ];
    expect(replyText(messages)).toBe("");
  });

  it("reads every assistant message when there is no user message", () => {
    expect(replyText([assistant(text("a")), assistant(text("b"))])).toBe("ab");
  });

  it("skips assistant messages without content", () => {
    expect(
      replyText([user("Hi"), { type: "assistant" }, assistant(text("Yes"))]),
    ).toBe("Yes");
  });
});

describe("outputSince", () => {
  const history = [user("Hi"), assistant(text("OLD"))];
  it("gives the last text of the answer, as without steering", () => {
    expect(
      outputSince(
        [...history, user("P"), assistant(text("a")), assistant(text("b"))],
        "P",
      ),
    ).toBe("b");
  });
  it("keeps an answer finished before a steering message", () => {
    expect(
      outputSince(
        [
          ...history,
          user("P"),
          assistant(text("one")),
          user("more"),
          assistant(text("two")),
        ],
        "P",
      ),
    ).toBe("one\n\ntwo");
  });
  it("never gives an imported turn, also when nothing was written", () => {
    expect(outputSince([...history, user("P")], "P")).toBeNull();
    expect(outputSince([...history, user("reworded")], "P")).toBeNull();
  });
});

describe("idsAfterLastText", () => {
  const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const tool = (id: string, status = "completed") => ({
    type: "tool",
    state: {
      status,
      input: { timerId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
      content: [{ type: "text", text: JSON.stringify({ requestId: id }) }],
    },
  });

  it("gives what was made after the last text, not a tool's input", () => {
    expect(
      idsAfterLastText([
        user("Hi"),
        assistant(tool(A)),
        assistant(text("Changing the timer."), tool(B)),
        assistant(text(" ")),
      ]),
    ).toEqual([B]);
  });

  it("is empty when the text came last, there is none, or the call failed", () => {
    expect(
      idsAfterLastText([user("Hi"), assistant(tool(A)), assistant(text("Ok"))]),
    ).toEqual([]);
    expect(
      idsAfterLastText([
        assistant(text("Earlier")),
        user("Hi"),
        assistant(tool(A)),
      ]),
    ).toEqual([]);
    expect(
      idsAfterLastText([user("Hi"), assistant(text("Ok"), tool(A, "error"))]),
    ).toEqual([]);
  });
});
