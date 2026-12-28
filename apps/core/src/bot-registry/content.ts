// What a published version holds, made from a bot (Phase 11 step 5): its
// instructions, timers, triggers, watches and needs. Never its conversation, memory,
// files, settings or internal access, nor anything that names the publisher's
// chats or people: a trigger's or watch's chat lists become a "which chats?" the
// installer fills in.
//
// Also the comparisons an update needs: which parts the user changed since
// installing, and which needs of a version the bot does not hold yet.

import type {
  RegistryContent,
  RegistryNeeds,
  RegistryTimer,
  RegistryTrigger,
  RegistryWatch,
} from "@brokk/db";
import type { TimerRow, TriggerRow } from "../schedules/store.js";
import type { WatchRow } from "../watches/store.js";
import type { ChangedParts } from "./types.js";
import { watchOf, type WatchPublisher } from "./watches.js";

export type {
  RegistryContent,
  RegistryNeeds,
  RegistryTimer,
  RegistryTrigger,
  RegistryWatch,
};

export const REGISTRY_NAME_MAX = 40;
export const DESCRIPTION_MAX = 200;
export const NOTES_MAX = 500;
const SLUG_MAX = 40;

/** A bot's integration grants and tool grants, as needs. */
export function needsOf(
  grants: readonly { integration: string; capabilities: readonly string[] }[],
  toolGrants: readonly string[],
): RegistryNeeds {
  const integrations: Record<string, string[]> = {};
  for (const g of [...grants].sort((a, b) =>
    a.integration.localeCompare(b.integration),
  )) {
    if (g.capabilities.length > 0)
      integrations[g.integration] = [...new Set(g.capabilities)].sort();
  }
  return { integrations, tools: [...new Set(toolGrants)].sort() };
}

export function timerOf(t: TimerRow): RegistryTimer {
  return {
    label: t.label,
    schedule: {
      times: [...t.schedule.times],
      days: t.schedule.days ? [...t.schedule.days] : null,
    },
    instruction: t.instruction,
    enabled: t.enabled,
  };
}

/** A trigger without the publisher's chats. */
export function triggerOf(t: TriggerRow): RegistryTrigger {
  return {
    label: t.label,
    integration: t.integration,
    filter: {
      chatKind: t.filter.chatKind,
      chatIds: null,
      excludeChatIds: null,
      fromOwner: t.filter.fromOwner,
      mentionsOwner: t.filter.mentionsOwner,
      kinds: t.filter.kinds ? [...t.filter.kinds] : null,
    },
    needsChats: t.filter.chatIds !== null && t.filter.chatIds.length > 0,
    instruction: t.instruction,
    collectSeconds: t.collect_seconds,
    enabled: t.enabled,
  };
}

/** The content a bot would publish now. A watch that cannot be shared is not in it. */
export function contentOf(bot: {
  instructions: string;
  grants: readonly { integration: string; capabilities: readonly string[] }[];
  toolGrants: readonly string[];
  timers: readonly TimerRow[];
  triggers: readonly TriggerRow[];
  watches: readonly WatchRow[];
  publisher: WatchPublisher;
}): RegistryContent {
  return {
    instructions: bot.instructions,
    needs: needsOf(bot.grants, bot.toolGrants),
    timers: bot.timers.map(timerOf),
    triggers: bot.triggers.map(triggerOf),
    watches: bot.watches.flatMap((w) => watchOf(w, bot.publisher) ?? []),
  };
}

/**
 * JSON with object keys sorted. Content read back from `jsonb` has its keys
 * in PostgreSQL's order, not the order it was written in.
 */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** Order-free comparison of two lists by their JSON. */
function sameList<T>(a: readonly T[], b: readonly T[], key: (x: T) => unknown) {
  if (a.length !== b.length) return false;
  const s = (l: readonly T[]) => l.map((x) => canonical(key(x))).sort();
  const sa = s(a);
  const sb = s(b);
  return sa.every((v, i) => v === sb[i]);
}

/**
 * A trigger as compared for "changed since installing": its chats are the
 * user's own fill-in, not a change, so they are left out.
 */
const triggerKey = (t: RegistryTrigger) => ({
  label: t.label,
  integration: t.integration,
  filter: t.filter,
  instruction: t.instruction,
  collectSeconds: t.collectSeconds,
  enabled: t.enabled,
});

const watchKey = (w: RegistryWatch) => ({ ...w, needsChats: null });

/** Which parts of `now` differ from what the bot was installed with. */
export function changedParts(
  installed: RegistryContent,
  now: RegistryContent,
): ChangedParts {
  return {
    instructions: installed.instructions !== now.instructions,
    timers: !sameList(installed.timers, now.timers, (t) => t),
    triggers: !sameList(installed.triggers, now.triggers, triggerKey),
    watches: !sameList(installed.watches ?? [], now.watches ?? [], watchKey),
  };
}

/** Whether publishing `next` would repeat `prev` exactly. */
export function sameContent(prev: RegistryContent, next: RegistryContent) {
  const c = changedParts(prev, next);
  return (
    !c.instructions &&
    !c.timers &&
    !c.triggers &&
    !c.watches &&
    sameList([prev.needs.integrations], [next.needs.integrations], (x) => x) &&
    sameList(prev.needs.tools, next.needs.tools, (x) => x) &&
    sameList(prev.triggers, next.triggers, (t) => t.needsChats) &&
    sameList(prev.watches ?? [], next.watches ?? [], (w) => w.needsChats)
  );
}

/** The needs of `wanted` that `held` does not cover. */
export function missingNeeds(
  wanted: RegistryNeeds,
  held: RegistryNeeds,
): RegistryNeeds {
  const integrations: Record<string, string[]> = {};
  for (const [name, caps] of Object.entries(wanted.integrations)) {
    const have = held.integrations[name] ?? [];
    const miss = caps.filter((c) => !have.includes(c));
    if (miss.length > 0) integrations[name] = miss;
  }
  return {
    integrations,
    tools: wanted.tools.filter((t) => !held.tools.includes(t)),
  };
}

/**
 * What an update adds: needs of the new version that the installed version
 * did not ask for and the bot does not already hold. A need the user left
 * unticked at install is not new, so it never blocks an update.
 */
export function newNeeds(
  next: RegistryNeeds,
  installed: RegistryNeeds,
  held: RegistryNeeds,
): RegistryNeeds {
  return missingNeeds(missingNeeds(next, installed), held);
}

export function noNeeds(n: RegistryNeeds): boolean {
  return Object.keys(n.integrations).length === 0 && n.tools.length === 0;
}

/** Whether `a` and `b` ask for exactly the same. */
export function sameNeeds(a: RegistryNeeds, b: RegistryNeeds): boolean {
  return noNeeds(missingNeeds(a, b)) && noNeeds(missingNeeds(b, a));
}

/**
 * A slug from a name: lower case ASCII letters, digits and single `-`.
 * A name with none of those (Thai, say) gives "bot".
 */
export function slugOf(name: string): string {
  const s = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/, "");
  return s === "" ? "bot" : s;
}

/** "Butler" taken: "Butler 2", then 3… within the name's 40 characters. */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  for (let n = 2; ; n++) {
    const suffix = ` ${n}`;
    const candidate = `${name.slice(0, REGISTRY_NAME_MAX - suffix.length).trimEnd()}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
