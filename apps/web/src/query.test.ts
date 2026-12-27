import { describe, expect, it } from "vitest";
import { withParam } from "./query";

describe("withParam", () => {
  it("sets a parameter and keeps the others", () => {
    expect(withParam("/alerts", "?bot=b1", "unread", "1")).toBe(
      "/alerts?bot=b1&unread=1",
    );
  });
  it("replaces a value rather than adding a second", () => {
    expect(withParam("/feed", "?bot=b1", "bot", "b2")).toBe("/feed?bot=b2");
  });
  it("leaves no question mark when the last one goes", () => {
    expect(withParam("/feed", "?bot=b1", "bot", undefined)).toBe("/feed");
  });
});
