// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { dragCloses, ownSwipeBack, swipeCommits } from "./gestures";

const iphone =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15";
const android = "Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/140.0";

describe("ownSwipeBack", () => {
  it("leaves the edge to iOS Safari in a tab, which goes Back itself", () => {
    expect(ownSwipeBack({ userAgent: iphone, maxTouchPoints: 5 }, false)).toBe(
      false,
    );
  });

  it("swipes in the app on the home screen, where iOS has none", () => {
    expect(ownSwipeBack({ userAgent: iphone, maxTouchPoints: 5 }, true)).toBe(
      true,
    );
    expect(
      ownSwipeBack(
        { userAgent: iphone, maxTouchPoints: 5, standalone: true },
        false,
      ),
    ).toBe(true);
  });

  it("counts an iPad that says it is a Mac as iOS", () => {
    expect(
      ownSwipeBack(
        { userAgent: "Macintosh", maxTouchPoints: 5, platform: "MacIntel" },
        false,
      ),
    ).toBe(false);
  });

  it("swipes on other touch browsers and never without touch", () => {
    expect(ownSwipeBack({ userAgent: android, maxTouchPoints: 5 }, false)).toBe(
      true,
    );
    expect(ownSwipeBack({ userAgent: "Linux", maxTouchPoints: 0 }, false)).toBe(
      false,
    );
  });
});

describe("swipeCommits", () => {
  it("goes Back past a third of the screen", () => {
    expect(swipeCommits(140, 0, 390)).toBe(true);
    expect(swipeCommits(120, 0.1, 390)).toBe(false);
  });

  it("goes Back on a flick, but not on a twitch", () => {
    expect(swipeCommits(60, 0.8, 390)).toBe(true);
    expect(swipeCommits(20, 0.8, 390)).toBe(false);
  });
});

describe("dragCloses", () => {
  it("closes past a quarter of the sheet or on a flick", () => {
    expect(dragCloses(130, 0, 500)).toBe(true);
    expect(dragCloses(100, 0.2, 500)).toBe(false);
    expect(dragCloses(40, 0.9, 500)).toBe(true);
    expect(dragCloses(10, 0.9, 500)).toBe(false);
  });
});
