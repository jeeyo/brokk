// Trigger filters (addendum, "Trigger filter"): checking, matching and the
// filter in words.

import { EVENT_KINDS } from "@brokk/db";
import { ServiceError, type TriggerFilter } from "../services.js";

export const DEFAULT_FILTER: TriggerFilter = {
  chatKind: "group",
  chatIds: null,
  excludeChatIds: null,
  fromOwner: false,
  mentionsOwner: null,
  kinds: null,
};

const KEYS = [
  "chatKind",
  "chatIds",
  "excludeChatIds",
  "fromOwner",
  "mentionsOwner",
  "kinds",
];

function chatIdList(v: unknown, field: string, max: number): string[] | null {
  if (v === null || v === undefined) return null;
  if (!Array.isArray(v) || v.length < 1 || v.length > max)
    throw new ServiceError("bad_input", field);
  for (const id of v) {
    if (typeof id !== "string" || id.length < 1 || id.length > 200)
      throw new ServiceError("bad_input", field);
  }
  return [...new Set(v as string[])];
}

/** Checks a filter. Missing fields take the defaults. */
export function checkFilter(value: unknown, field = "filter"): TriggerFilter {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ServiceError("bad_input", field);
  const v = value as Record<string, unknown>;
  for (const k of Object.keys(v))
    if (!KEYS.includes(k)) throw new ServiceError("bad_input", field);
  const chatKind =
    v["chatKind"] === undefined ? DEFAULT_FILTER.chatKind : v["chatKind"];
  if (
    chatKind !== null &&
    chatKind !== "group" &&
    chatKind !== "direct" &&
    chatKind !== "feed"
  )
    throw new ServiceError("bad_input", field);
  const fromOwner =
    v["fromOwner"] === undefined ? DEFAULT_FILTER.fromOwner : v["fromOwner"];
  if (fromOwner !== null && typeof fromOwner !== "boolean")
    throw new ServiceError("bad_input", field);
  const mentionsOwner = v["mentionsOwner"] ?? null;
  if (mentionsOwner !== null && mentionsOwner !== true)
    throw new ServiceError("bad_input", field);
  let kinds: string[] | null = null;
  if (v["kinds"] !== null && v["kinds"] !== undefined) {
    const k = v["kinds"];
    if (!Array.isArray(k) || k.length < 1)
      throw new ServiceError("bad_input", field);
    for (const x of k) {
      if (
        !(EVENT_KINDS as readonly string[]).includes(x as string) ||
        x === "unsend"
      ) {
        throw new ServiceError("bad_input", field);
      }
    }
    kinds = [...new Set(k as string[])];
  }
  return {
    chatKind: chatKind as TriggerFilter["chatKind"],
    chatIds: chatIdList(v["chatIds"], field, 50),
    excludeChatIds: chatIdList(v["excludeChatIds"], field, 1000),
    fromOwner: fromOwner as boolean | null,
    mentionsOwner: mentionsOwner as true | null,
    kinds,
  };
}

export interface FilterableEvent {
  chatId: string;
  chatKind: string;
  fromOwner: boolean;
  mentionsOwner: boolean;
  kind: string;
  editOf: string | null;
}

/** All fields ANDed. Edits and unsend markers never match. */
export function matchesFilter(f: TriggerFilter, e: FilterableEvent): boolean {
  if (e.editOf !== null || e.kind === "unsend") return false;
  if (f.chatKind !== null && e.chatKind !== f.chatKind) return false;
  if (f.chatIds !== null && !f.chatIds.includes(e.chatId)) return false;
  if (f.excludeChatIds !== null && f.excludeChatIds.includes(e.chatId))
    return false;
  if (f.fromOwner !== null && e.fromOwner !== f.fromOwner) return false;
  if (f.mentionsOwner === true && !e.mentionsOwner) return false;
  if (f.kinds !== null && !f.kinds.includes(e.kind)) return false;
  return true;
}

function names(
  ids: readonly string[],
  chatNames: Record<string, string | null>,
): string {
  return ids.map((id) => chatNames[id] ?? id).join(", ");
}

/** The filter in words, with the latest stored chat names. */
export function filterText(
  f: TriggerFilter,
  chatNames: Record<string, string | null> = {},
): string {
  const parts: string[] = [];
  parts.push(
    f.chatKind === "group"
      ? "Group chats"
      : f.chatKind === "direct"
        ? "One-to-one chats"
        : f.chatKind === "feed"
          ? "Feeds"
          : "All chats",
  );
  if (f.chatIds) parts.push(`only ${names(f.chatIds, chatNames)}`);
  if (f.excludeChatIds) parts.push(`not ${names(f.excludeChatIds, chatNames)}`);
  if (f.fromOwner === false) parts.push("not your own messages");
  if (f.fromOwner === true) parts.push("only your own messages");
  if (f.mentionsOwner) parts.push("only messages that mention you");
  if (f.kinds) parts.push(`kinds: ${f.kinds.join(", ")}`);
  return parts.join("; ");
}
