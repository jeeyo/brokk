// Turns "@Name" in a LINE message into mentions. LINE tags someone only when
// the message names their id and where the name stands; the text alone does
// nothing. brokk finds the ids, so a bot can neither see nor invent one.

import { LINE_MENTIONS_MAX, type LineMention } from "@brokk/integration-api";
import { ToolError } from "./types.js";

export interface LinePerson {
  id: string;
  name: string;
}

/** A mention as a proposal stores it, with the name for its card. */
export type NamedMention = LineMention & { name: string };

const WORD = /[\p{L}\p{M}\p{N}]/u;

/** Whether a name ends at `at`: "@Ann" is not a mention in "@Anna". */
const wordAt = (text: string, at: number) =>
  WORD.test(String.fromCodePoint(text.codePointAt(at) ?? 0));

/**
 * The people `text` mentions, in order: the longest known name after each
 * "@", whatever its case. An "@" inside a word (an email address) and an
 * unknown name stay text. `ambiguous_name` when several people have the name.
 */
export function findMentions(
  text: string,
  people: readonly LinePerson[],
): NamedMention[] {
  const found: NamedMention[] = [];
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    if (at > 0 && WORD.test(text[at - 1] as string)) continue;
    const from = at + 1;
    const matches = people.filter(({ name }) => {
      const end = from + name.length;
      return (
        name !== "" &&
        text.slice(from, end).toLowerCase() === name.toLowerCase() &&
        (end >= text.length || !wordAt(text, end))
      );
    });
    const longest = Math.max(...matches.map((p) => p.name.length));
    const [person, other] = matches.filter((p) => p.name.length === longest);
    if (!person) continue;
    if (other) throw new ToolError("ambiguous_name");
    const end = from + longest;
    found.push({ start: at, end, userId: person.id, name: person.name });
    at = end - 1;
  }
  if (found.length > LINE_MENTIONS_MAX)
    throw new ToolError("bad_input", "text");
  return found;
}
