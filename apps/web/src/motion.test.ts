// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { pageLevel, tabStack } from "./App";
import { defaultPath, tabs } from "./pages";
import { pageDirection } from "./motion";

describe("pageLevel", () => {
  it("is 0 on a tab and counts the steps back to one", () => {
    expect(pageLevel("/bots")).toBe(0);
    expect(pageLevel("/feed?bot=b1")).toBe(0);
    expect(pageLevel("/bots/b1")).toBe(1);
    expect(pageLevel("/bots/b1/about")).toBe(2);
    expect(pageLevel("/bots/b1/memory")).toBe(3);
  });

  it("is undefined for a path that is no page", () => {
    expect(pageLevel("/nowhere")).toBeUndefined();
  });
});

describe("pageDirection", () => {
  it("pushes going deeper and goes back coming up", () => {
    expect(pageDirection(0, 1, false, false)).toBe("push");
    expect(pageDirection(2, 1, true, true)).toBe("back");
    // Back to a parent opened directly (no history): still back.
    expect(pageDirection(1, 0, false, false)).toBe("back");
  });

  it("cross-fades between tabs", () => {
    expect(pageDirection(0, 0, false, false)).toBe("tab");
  });

  it("follows the history between pages at the same depth", () => {
    expect(pageDirection(1, 1, false, false)).toBe("push");
    expect(pageDirection(1, 1, true, true)).toBe("back");
    expect(pageDirection(1, 1, true, false)).toBe("push");
  });

  it("does not move the first page", () => {
    expect(pageDirection(undefined, 1, false, false)).toBe("none");
  });
});

describe("tabStack", () => {
  it("puts Bots under every other tab, so Back goes there and then out", () => {
    expect(tabStack("/bots")).toEqual(["/bots"]);
    expect(tabStack("/feed")).toEqual(["/bots", "/feed"]);
    expect(tabStack("/alerts")).toEqual(["/bots", "/alerts"]);
  });

  it("has the home tab first in the tab bar", () => {
    expect(tabs[0]?.path).toBe(defaultPath);
  });
});
