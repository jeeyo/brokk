// What a watch judges (Phase 13): one event, or one item of a read, written
// as the text the decision model is asked about.

import { createHash } from "node:crypto";
import type { LineMessage } from "../integrations/line-queries.js";

/** A small model reads a few thousand tokens; Thai can take one per character. */
export const ITEM_MAX_CHARS = 3_000;

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)} [cut]`;

/** JSON with object keys sorted, so the same reading always has the same hash. */
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object")
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, x]) => [k, stable(x)]),
    );
  return v;
}

export function hashOf(content: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(stable(content)) ?? "null", "utf8")
    .digest("hex");
}

/** Everything that is not one of a watch's choices is one of these. */
export const MESSAGE_REST = ["for someone else", "just talking"] as const;
export const READING_REST = ["nothing to report"] as const;
export const MESSAGE_QUESTION = "What is this message?";
export const READING_QUESTION = "What does this show?";

const THAI = /[\u0e00-\u0e7f]/;
/** Everyday Thai words that hold a short name (Thai has no spaces): road, and the province. */
const NOT_NAMES = ["ถนน", "นนทบุรี", "นนท์"];
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `text` with each of the names (and @name) as `owner`. */
export function withOwnerName(
  text: string,
  names: readonly string[],
  owner: string,
): string {
  const all = [...new Set([owner, ...names])]
    .filter((n) => n.trim() !== "")
    .sort((a, b) => b.length - a.length);
  if (all.length === 0) return text;
  const words = NOT_NAMES.filter((w) => !all.includes(w)).map(escaped);
  const one = all.map((n) =>
    THAI.test(n)
      ? escaped(n)
      : `(?<![\\p{L}\\p{N}_])${escaped(n)}(?![\\p{L}\\p{N}_])`,
  );
  return text.replace(
    new RegExp(`(${words.join("|") || "(?!)"})|@?(?:${one.join("|")})`, "giu"),
    (whole: string, word: string | undefined) => word ?? owner,
  );
}

export interface OwnerNames {
  /** What the choices call the owner. */
  owner: string;
  names: readonly string[];
}

/**
 * A message as the model is asked about it: who writes where, and the text.
 * In tests on 2026-12-25 Laya judged worse with earlier messages, or as JSON.
 */
export function messageState(m: LineMessage, o: OwnerNames): string {
  const from = m.byBrokk || m.fromOwner ? o.owner : (m.senderName ?? "Someone");
  const text = withOwnerName(
    cut(m.text ?? "", ITEM_MAX_CHARS),
    o.names,
    o.owner,
  );
  const to =
    m.mentionsOwner && !text.includes(o.owner) ? `${o.owner}, ${text}` : text;
  return m.chatKind === "direct" && from !== o.owner
    ? `Private message from ${from} to ${o.owner}: ${to}`
    : `${m.chatKind === "direct" ? "Private chat" : "Group chat"}. ${from} writes: ${to}`;
}

export function readingState(
  title: string,
  read: string,
  content: unknown,
): string {
  return cut(
    `${title}, ${read.replaceAll("_", " ")}: ${JSON.stringify(stable(content))}`,
    ITEM_MAX_CHARS,
  );
}
