import { describe, expect, it } from "vitest";
import { returnToFrom } from "./Login";

describe("returnToFrom", () => {
  it("keeps a local path and refuses anything else", () => {
    expect(returnToFrom("?returnTo=%2Fbots%2Fx")).toBe("/bots/x");
    expect(returnToFrom("")).toBe("/");
    expect(returnToFrom("?returnTo=https%3A%2F%2Fevil.example.test")).toBe("/");
    expect(returnToFrom("?returnTo=%2F%2Fevil.example.test")).toBe("/");
    expect(returnToFrom("?returnTo=%2Fauth%2Flogin")).toBe("/");
    expect(returnToFrom("?returnTo=%2Flogin")).toBe("/");
  });
});
