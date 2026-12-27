// The Requests page's two lists, from the cards read and the changes since.

import type { ApiCard } from "./api/phase3";

/**
 * The cards waiting for an answer, in the order given, and the others, the
 * last answered first. A card in `changed` stands in for the one read; one
 * read twice (answered between two reads) counts as last read.
 */
export function splitRequests(
  cards: readonly ApiCard[],
  changed: ReadonlyMap<string, ApiCard> = new Map(),
): { open: ApiCard[]; past: ApiCard[] } {
  const byId = new Map<string, ApiCard>();
  for (const c of cards) byId.set(c.requestId, changed.get(c.requestId) ?? c);
  const all = [...byId.values()];
  const at = (c: ApiCard) => c.answeredAt ?? c.createdAt;
  return {
    open: all.filter((c) => c.state === "proposed"),
    past: all
      .filter((c) => c.state !== "proposed")
      .sort((a, b) => at(b).localeCompare(at(a))),
  };
}
