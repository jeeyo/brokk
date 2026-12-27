import { describe, expect, it } from "vitest";
import { lineDiff } from "./diff";

describe("lineDiff", () => {
  it("marks kept, removed and added lines in order", () => {
    expect(
      lineDiff(
        "Be brief.\nSummarise at 08:00.\nThai.",
        "Be brief.\nSummarise at 07:00.\nThai.\nSkip groups.",
      ),
    ).toEqual([
      { kind: "same", text: "Be brief." },
      { kind: "removed", text: "Summarise at 08:00." },
      { kind: "added", text: "Summarise at 07:00." },
      { kind: "same", text: "Thai." },
      { kind: "added", text: "Skip groups." },
    ]);
  });

  it("treats empty instructions as no lines", () => {
    expect(lineDiff("", "New.")).toEqual([{ kind: "added", text: "New." }]);
    expect(lineDiff("Old.", "")).toEqual([{ kind: "removed", text: "Old." }]);
    expect(lineDiff("", "")).toEqual([]);
  });
});
