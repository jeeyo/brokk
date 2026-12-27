// brokk's two collections under the owner's principal: makes sure they
// exist (creating each with an extended MKCOL when missing) and lists every
// calendar collection directly under /<owner>/.
import {
  IntegrationError,
  type CaldavCollection,
  type CaldavItemKind,
  type CollectionKind,
} from "@brokk/integration-api";
import type { CaldavClient } from "./client.js";

export interface CollectionNames {
  owner: string;
  events: string;
  tasks: string;
}

export interface EnsureResult {
  /** Collection ids created by this call. */
  created: string[];
  /** Collection ids that are missing and could not be created. */
  missing: string[];
}

const DISPLAY = { events: "brokk events", tasks: "brokk tasks" } as const;

export class Collections {
  readonly owner: string;
  readonly eventsId: string;
  readonly tasksId: string;

  constructor(
    private readonly client: CaldavClient,
    names: CollectionNames,
  ) {
    this.owner = names.owner;
    this.eventsId = `${names.owner}/${names.events}`;
    this.tasksId = `${names.owner}/${names.tasks}`;
  }

  /** brokk's writable collection for an item kind. */
  writableFor(kind: CaldavItemKind): string {
    return kind === "event" ? this.eventsId : this.tasksId;
  }

  isBrokk(id: string): boolean {
    return id === this.eventsId || id === this.tasksId;
  }

  /**
   * Checks both collections with a depth-0 PROPFIND and creates a missing
   * one. Throws upstream_unavailable when Radicale does not answer.
   */
  async ensure(): Promise<EnsureResult> {
    const result: EnsureResult = { created: [], missing: [] };
    for (const [id, component, name] of [
      [this.eventsId, "VEVENT", DISPLAY.events],
      [this.tasksId, "VTODO", DISPLAY.tasks],
    ] as const) {
      const status = await this.client.propfind0(id);
      if (status === 207 || status === 200) continue;
      if (status === 404) {
        const made = await this.client.makeCalendar(id, component, name);
        if (made === 201 || made === 200) {
          result.created.push(id);
          continue;
        }
      }
      result.missing.push(id);
    }
    return result;
  }

  /** Every calendar collection directly under the owner's principal; brokk's first, then by name. */
  async list(): Promise<CaldavCollection[]> {
    const calendars = await this.client.calendars(this.owner);
    const out: CaldavCollection[] = [];
    for (const c of calendars) {
      const segments = c.id.split("/");
      if (segments.length !== 2 || segments[0] !== this.owner) continue;
      const kind = kindOf(c.components);
      if (!kind) continue;
      const brokk = this.isBrokk(c.id);
      out.push({
        id: c.id,
        name: c.displayName ?? segments[1] ?? c.id,
        kind,
        brokk,
        writable: brokk,
      });
    }
    return out.sort(
      (a, b) =>
        Number(b.brokk) - Number(a.brokk) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
  }

  /** The listed collections holding a kind; `only` narrows to one id (bad_input `collection` when it is not listed). */
  async readable(kind: CaldavItemKind, only?: string): Promise<string[]> {
    const wanted = kind === "event" ? "events" : "tasks";
    const all = (await this.list()).filter(
      (c) => c.kind === wanted || c.kind === "both",
    );
    if (only === undefined) return all.map((c) => c.id);
    const id = only.replace(/^\/+|\/+$/g, "");
    if (!all.some((c) => c.id === id)) {
      throw new IntegrationError("bad_input", "collection");
    }
    return [id];
  }
}

export function kindOf(components: readonly string[]): CollectionKind | null {
  if (components.length === 0) return "both";
  const events = components.includes("VEVENT");
  const tasks = components.includes("VTODO");
  if (events && tasks) return "both";
  if (events) return "events";
  if (tasks) return "tasks";
  return null;
}
