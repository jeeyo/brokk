import { describe, expect, it } from "vitest";
import { evaluate, parseRules, wildcardMatch } from "../src/rules.js";
import { parseJsonc } from "../src/jsonc.js";

describe("wildcardMatch", () => {
  it("matches whole values, with * matching anything including /", () => {
    expect(wildcardMatch("*", "anything/at/all")).toBe(true);
    expect(wildcardMatch("brokk_*", "brokk_feed_post")).toBe(true);
    expect(wildcardMatch("brokk_*", "xbrokk_feed_post")).toBe(false);
    expect(wildcardMatch("notes/*", "notes/a/b")).toBe(true);
    expect(wildcardMatch("read", "read2")).toBe(false);
    expect(wildcardMatch("a.b", "aXb")).toBe(false);
    expect(wildcardMatch("*.env", ".env")).toBe(true);
  });
});

describe("evaluate", () => {
  const rules = parseRules(
    [
      { action: "*", resource: "*", effect: "allow" },
      { action: "*", resource: "*", effect: "deny" },
      { action: "brokk_*", resource: "*", effect: "allow" },
      { action: "brokk_timer_create", resource: "*", effect: "deny" },
      { action: "read", resource: "notes/*", effect: "ask" },
    ],
    "test",
  );

  it("lets the last matching rule win", () => {
    expect(evaluate(rules, "shell", "*")).toBe("deny");
    expect(evaluate(rules, "brokk_feed_post", "*")).toBe("allow");
    expect(evaluate(rules, "brokk_timer_create", "*")).toBe("deny");
    expect(evaluate(rules, "read", "notes/x")).toBe("ask");
    expect(evaluate(rules, "read", "../x")).toBe("deny");
  });

  it("falls back to allow when nothing matches, like OpenCode's base list", () => {
    expect(evaluate([], "shell", "*")).toBe("allow");
    expect(evaluate([], "shell", "*", "deny")).toBe("deny");
  });

  it("refuses a malformed rule", () => {
    expect(() =>
      parseRules([{ action: "x", resource: "*", effect: "maybe" }], "t"),
    ).toThrow(/permission 0/);
    expect(() => parseRules({}, "t")).toThrow(/must be a list/);
  });
});

describe("parseJsonc", () => {
  it("reads comments and trailing commas but keeps them inside strings", () => {
    expect(
      parseJsonc(`// head
      { "a": "x // not a comment", /* gone */ "b": [1, 2,], "c": "/* kept */", }`),
    ).toEqual({ a: "x // not a comment", b: [1, 2], c: "/* kept */" });
  });
});
