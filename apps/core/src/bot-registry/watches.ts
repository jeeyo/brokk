// A watch as the registry shares it. The small model that judges a watch
// knows its owner only by name, so the choices name the publisher: publishing
// puts a marker there, and installing puts the installer's name. Never
// shared: the publisher's other names, their chats, and any text a read is
// given (a calendar's id, say).

import type { CapabilityDeclaration } from "@brokk/integration-api";
import type { RegistryWatch, WatchSource } from "@brokk/db";
import { LABEL_MAX } from "../schedules/schedule.js";
import { watchedRead } from "../watches/source.js";
import {
  CHOICE_MAX_CHARS,
  nameInChoices,
  type WatchRow,
} from "../watches/store.js";

/** Stands for the owner's name in a published watch's label and choices. */
export const OWNER_MARK = "{owner}";

/** What publishing needs to know of the bot's owner and the integrations. */
export interface WatchPublisher {
  ownerName: string;
  declaration: (integration: string) => CapabilityDeclaration | undefined;
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Latin letters and digits beside a name make it another word ("Al" in
 * "also"). Other scripts, Thai among them, write names without spaces.
 */
const PART_OF_WORD = "[\\p{Script=Latin}\\p{N}_]";

function markOwner(text: string, names: readonly string[]): string {
  // The longest first: "Sam Lee" before "Sam".
  const sorted = names
    .map((n) => n.trim())
    .filter((n) => n !== "")
    .sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return text;
  const any = sorted.map(escaped).join("|");
  return text.replace(
    new RegExp(`(?<!${PART_OF_WORD})(?:${any})(?!${PART_OF_WORD})`, "giu"),
    () => OWNER_MARK,
  );
}

function sharedSource(
  s: WatchSource,
  declaration: WatchPublisher["declaration"],
): RegistryWatch["source"] | undefined {
  if (s.kind === "events")
    return {
      kind: "events",
      integration: s.integration,
      filter: {
        chatKind: s.filter.chatKind,
        chatIds: null,
        excludeChatIds: null,
        fromOwner: s.filter.fromOwner,
        mentionsOwner: s.filter.mentionsOwner,
        kinds: s.filter.kinds ? [...s.filter.kinds] : null,
      },
    };
  const d = declaration(s.integration);
  const specs = d && watchedRead(d, s.read)?.input;
  if (!specs) return undefined;
  const input: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(s.input)) {
    const spec = specs[k];
    if (spec && spec.type !== "string") input[k] = v;
    else if (!spec || spec.required) return undefined;
  }
  return { kind: "read", integration: s.integration, read: s.read, input };
}

/** The watch to publish; undefined when it works only with the publisher's own ids. */
export function watchOf(
  w: WatchRow,
  p: WatchPublisher,
): RegistryWatch | undefined {
  const source = sharedSource(w.source, p.declaration);
  if (!source) return undefined;
  const names = [p.ownerName, nameInChoices(p.ownerName), ...w.owner_names];
  return {
    label: markOwner(w.label, names),
    source,
    needsChats:
      w.source.kind === "events" && (w.source.filter.chatIds ?? []).length > 0,
    choices: w.choices.map((c) => markOwner(c, names)),
    sensitivity: w.sensitivity,
    instruction: w.instruction,
    everyMinutes: w.every_minutes,
    hours: w.hours ? { ...w.hours } : null,
    maxWakesPerDay: w.max_wakes_per_day,
    enabled: w.enabled,
  };
}

/** The marker replaced by a name, within what the field may hold. */
function fill(text: string, ownerName: string, max: number): string {
  return text
    .replaceAll(OWNER_MARK, () => nameInChoices(ownerName))
    .slice(0, max)
    .trim();
}

/** A published watch as the body that makes one, for its new owner. */
export function watchBody(
  w: RegistryWatch,
  o: { ownerName: string; ownerNames: string[]; chatIds: string[] | null },
) {
  const off = w.needsChats && o.chatIds === null;
  return {
    label: fill(w.label, o.ownerName, LABEL_MAX),
    source:
      w.source.kind === "events"
        ? { ...w.source, filter: { ...w.source.filter, chatIds: o.chatIds } }
        : w.source,
    choices: w.choices.map((c) => fill(c, o.ownerName, CHOICE_MAX_CHARS)),
    ownerNames: o.ownerNames,
    sensitivity: w.sensitivity,
    instruction: w.instruction,
    everyMinutes: w.everyMinutes,
    hours: w.hours,
    maxWakesPerDay: w.maxWakesPerDay,
    enabled: w.enabled && !off,
  };
}
