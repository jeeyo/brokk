// Watches (Phase 13): what of an integration a watch can look at, worked out
// from its declaration alone. Nothing here, or in brokk-core's watch code,
// names an integration: one added later can be watched as soon as it
// declares `events` or a JSON read.
import type { CapabilityDeclaration, ReadDescription } from "./types.js";

/** Whether a watch can look at the integration's events. */
export function watchesEvents(d: CapabilityDeclaration): boolean {
  return d.capabilities.includes("events");
}

/** The reads a watch can look at: every JSON read but the refresh and those declared `watch: false`. */
export function watchableReads(d: CapabilityDeclaration): ReadDescription[] {
  if (!d.capabilities.includes("read")) return [];
  return d.reads.filter(
    (r) =>
      r.output === "json" && r.watch !== false && r.name !== d.watch?.refresh,
  );
}

/** One thing a read answered, judged on its own. */
export interface ReadItem {
  /** Names the item among the read's; "" for the whole reading. */
  key: string;
  content: unknown;
}

/**
 * A read's result as items: the entries of its declared list, or the whole
 * result as one. A result that does not have the declared shape is taken
 * whole, and entries without a key are named by their content.
 */
export function readItems(read: ReadDescription, result: unknown): ReadItem[] {
  const hint = read.watch;
  if (!hint) return [{ key: "", content: result }];
  const list = (result as Record<string, unknown> | null)?.[hint.list];
  if (!Array.isArray(list)) return [{ key: "", content: result }];
  const byKey = new Map<string, ReadItem>();
  for (const content of list as unknown[]) {
    const entry = (content ?? {}) as Record<string, unknown>;
    const parts = hint.key.map((k) => entry[k] ?? null);
    const key = JSON.stringify(
      parts.every((p) => p === null) ? content : parts,
    );
    byKey.set(key, { key, content });
  }
  return [...byKey.values()];
}
