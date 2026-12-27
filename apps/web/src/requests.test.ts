import { describe, expect, it } from "vitest";
import type { ApiCard } from "./api/phase3";
import { splitRequests } from "./requests";

const card = (
  requestId: string,
  state: ApiCard["state"],
  createdAt: string,
  answeredAt: string | null = null,
) => ({ requestId, state, createdAt, answeredAt }) as ApiCard;

const ids = (cards: ApiCard[]) => cards.map((c) => c.requestId);

describe("splitRequests", () => {
  const a = card("a", "proposed", "2026-12-03T00:00:00Z");
  const b = card("b", "proposed", "2026-12-02T00:00:00Z");
  const old = card(
    "old",
    "done",
    "2026-12-01T00:00:00Z",
    "2026-12-04T00:00:00Z",
  );
  const expired = card("expired", "expired", "2026-12-02T12:00:00Z");

  it("puts what waits first, and the last answered first among the past", () => {
    const { open, past } = splitRequests([a, b, expired, old]);
    expect(ids(open)).toEqual(["a", "b"]);
    expect(ids(past)).toEqual(["old", "expired"]);
  });

  it("moves answered cards to the past, two at once included", () => {
    const answered = (c: ApiCard, at: string) =>
      [c.requestId, { ...c, state: "done", answeredAt: at }] as [
        string,
        ApiCard,
      ];
    const { open, past } = splitRequests(
      [a, b, old],
      new Map([
        answered(a, "2026-12-05T00:00:00Z"),
        answered(b, "2026-12-06T00:00:00Z"),
      ]),
    );
    expect(open).toEqual([]);
    expect(ids(past)).toEqual(["b", "a", "old"]);
  });

  it("shows a card answered between the two reads once, as past", () => {
    const done = { ...a, state: "done" } as ApiCard;
    const { open, past } = splitRequests([a, done]);
    expect(open).toEqual([]);
    expect(ids(past)).toEqual(["a"]);
  });
});
