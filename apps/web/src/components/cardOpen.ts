// Whether a confirmation or approval card is open: a card still to answer,
// or one that failed (it has a Retry), is open; an answered one is folded to
// its heading and state until the owner opens it.

import { useState } from "react";

export function cardOpenByDefault(state: string): boolean {
  return state === "proposed" || state === "failed";
}

export function useCardOpen(state: string): [boolean, () => void] {
  const [chosen, setChosen] = useState<boolean | undefined>(undefined);
  const open = chosen ?? cardOpenByDefault(state);
  return [open, () => setChosen(!open)];
}
