import { describe, expect, it } from "vitest";
import { findMentions } from "./line-mentions.js";

const person = (n: number, name: string) => ({
  id: `u${String(n).repeat(32)}`,
  name,
});
const people = [
  person(1, "khemaphat"),
  person(2, "Som"),
  person(3, "Som Chai"),
  person(4, "Napat"),
  person(5, "Napat"),
  person(6, "สมชาย"),
];
const tagged = (text: string) =>
  findMentions(text, people).map((m) => [
    text.slice(m.start, m.end),
    m.userId[1],
  ]);

describe("findMentions", () => {
  it("finds people by name, in any case, after an emoji and in Thai", () => {
    expect(tagged("@khemaphat สวัสดีครับ 🙏")).toEqual([["@khemaphat", "1"]]);
    expect(tagged("🤖 @Khemaphat, @สมชาย: hi")).toEqual([
      ["@Khemaphat", "1"],
      ["@สมชาย", "6"],
    ]);
  });

  it("takes the longest name, and only a whole one", () => {
    expect(tagged("@som chai and @Som")).toEqual([
      ["@som chai", "3"],
      ["@Som", "2"],
    ]);
    expect(tagged("@Somsak @สมชายครับ")).toEqual([]);
  });

  it("leaves email addresses, unknown names and everyone as text", () => {
    expect(tagged("a@som @nobody @All @")).toEqual([]);
  });

  it("refuses a name two people share, and too many mentions", () => {
    expect(() => tagged("hi @Napat")).toThrow("ambiguous_name");
    expect(tagged("hi Napat")).toEqual([]);
    expect(() => tagged("@Som ".repeat(21))).toThrow("bad_input");
  });
});
