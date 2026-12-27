// An in-process double of brokk-caldav for brokk-core's tests (Phase 5
// addendum, "Core tests without Radicale"), built with Phase 2's
// createIntegrationServer and CALDAV_DECLARATION and answering from a map
// with the action flows of the addendum: create-if-absent, change and
// delete against a version, "already applied" and "changed since".
// Tests only; production code never imports it.

import { FIRST_ACCOUNT } from "@brokk/integration-api";
import {
  CALDAV_DECLARATION,
  IntegrationError,
  brokkItemRef,
  brokkUid,
  collectionOf,
  createIntegrationClient,
  createIntegrationServer,
  type ActionResponse,
  type CaldavActionItem,
  type CaldavCollection,
  type CaldavItem,
  type Input,
} from "@brokk/integration-api";
import { CALDAV_DEFAULTS, type CaldavConfig } from "../config.js";
import type { CaldavAccess } from "../integrations/registry.js";

export const DOUBLE_TOKEN = "ca1d".repeat(16);

export const EVENTS = "owner/brokk-events";
export const TASKS = "owner/brokk-tasks";
export const OWNER_CALENDAR = "owner/personal";

export const DOUBLE_COLLECTIONS: CaldavCollection[] = [
  {
    id: EVENTS,
    name: "brokk events",
    kind: "events",
    brokk: true,
    writable: true,
  },
  {
    id: TASKS,
    name: "brokk tasks",
    kind: "tasks",
    brokk: true,
    writable: true,
  },
  {
    id: OWNER_CALENDAR,
    name: "Personal",
    kind: "events",
    brokk: false,
    writable: false,
  },
];

type Fault =
  | "upstream_unavailable"
  | "internal"
  | "bad_input"
  /** The write is made, then the answer is lost (the slow proxy's drop_reply). */
  | "lost_reply";

const MANAGED = [
  "title",
  "allDay",
  "start",
  "end",
  "startDate",
  "endDate",
  "due",
  "dueDate",
  "completed",
  "location",
  "notes",
] as const;

function norm(v: unknown): unknown {
  if (v === undefined || v === null || v === "") return null;
  if (
    typeof v === "string" &&
    /T\d{2}:\d{2}/.test(v) &&
    !Number.isNaN(Date.parse(v))
  )
    return new Date(v).toISOString();
  return v;
}

export class CaldavDouble {
  readonly items = new Map<string, CaldavItem>();
  /** Every action call, in order: name and proposal id only. */
  readonly calls: { name: string; proposalId: string }[] = [];
  up = true;
  private faults: { action?: string; fault: Fault; times: number }[] = [];
  private version = 0;

  private nextVersion(): string {
    this.version += 1;
    return `"v${this.version}"`;
  }

  /** The next `times` matching actions fail with `fault`. */
  fail(fault: Fault, times = 1, action?: string): void {
    this.faults.push({ fault, times, ...(action ? { action } : {}) });
  }

  clearFaults(): void {
    this.faults = [];
  }

  /** An item the owner made in one of brokk's collections (no X-BROKK-PROPOSAL). */
  addOwnerItem(item: Partial<CaldavItem> & { itemRef: string }): CaldavItem {
    const full = this.item({ ...item, brokkItemId: null });
    this.items.set(full.itemRef, full);
    return full;
  }

  /** The owner edits an item: its version changes. */
  ownerEdit(itemRef: string, change: Partial<CaldavItem>): void {
    const it = this.items.get(itemRef);
    if (!it) throw new Error("no item");
    this.items.set(itemRef, { ...it, ...change, version: this.nextVersion() });
  }

  private item(p: Partial<CaldavItem> & { itemRef: string }): CaldavItem {
    const collection = p.collection ?? collectionOf(p.itemRef);
    const kind = p.kind ?? (collection === TASKS ? "task" : "event");
    return {
      itemRef: p.itemRef,
      brokkItemId: p.brokkItemId ?? null,
      collection,
      kind,
      title: p.title ?? null,
      allDay: kind === "event" ? (p.allDay ?? false) : null,
      start: p.start ?? null,
      end: p.end ?? null,
      startDate: p.startDate ?? null,
      endDate: p.endDate ?? null,
      due: p.due ?? null,
      dueDate: p.dueDate ?? null,
      completed: kind === "task" ? (p.completed ?? false) : null,
      location: p.location ?? null,
      notes: p.notes ?? null,
      recurring: false,
      version: p.version ?? this.nextVersion(),
    };
  }

  private fault(action: string): Fault | undefined {
    const f = this.faults.find(
      (x) => x.times > 0 && (x.action === undefined || x.action === action),
    );
    if (!f) return undefined;
    f.times -= 1;
    return f.fault;
  }

  private fieldsOf(fields: Input): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of MANAGED) if (k in fields) out[k] = fields[k];
    if (fields["allDay"] === true) {
      out["start"] = null;
      out["end"] = null;
      out["endDate"] = fields["endDate"] ?? fields["startDate"] ?? null;
    }
    return out;
  }

  private same(item: CaldavItem, fields: Record<string, unknown>): boolean {
    return Object.entries(fields).every(
      ([k, v]) =>
        norm(v) === norm((item as unknown as Record<string, unknown>)[k]),
    );
  }

  private act(
    name: string,
    proposalId: string,
    fields: Input,
  ): ActionResponse<CaldavActionItem> {
    this.calls.push({ name, proposalId });
    if (!this.up) throw new IntegrationError("upstream_unavailable");
    const fault = this.fault(name);
    if (fault && fault !== "lost_reply") throw new IntegrationError(fault);
    const verb = name.split("_")[0];
    const answer = (() => {
      if (verb === "create") {
        const collection = String(fields["collection"]);
        const itemRef = brokkItemRef(collection, proposalId);
        const uid = brokkUid(proposalId);
        const there = this.items.get(itemRef);
        if (there)
          return {
            outcome: "already_applied" as const,
            item: { itemRef, uid, version: there.version },
          };
        const it = this.item({
          ...(this.fieldsOf(fields) as Partial<CaldavItem>),
          itemRef,
          collection,
          kind: name.endsWith("_task") ? "task" : "event",
          brokkItemId: proposalId,
        });
        this.items.set(itemRef, it);
        return {
          outcome: "done" as const,
          item: { itemRef, uid, version: it.version },
        };
      }
      const itemRef = String(fields["itemRef"]);
      const ifMatch = String(fields["ifMatch"]);
      const it = this.items.get(itemRef);
      const uid = it?.brokkItemId ? brokkUid(it.brokkItemId) : "";
      if (verb === "change") {
        if (!it) throw new IntegrationError("not_found");
        const change = this.fieldsOf(fields);
        if (it.version !== ifMatch) {
          if (this.same(it, change))
            return {
              outcome: "already_applied" as const,
              item: { itemRef, uid, version: it.version },
            };
          throw new IntegrationError("changed_since");
        }
        const next = {
          ...it,
          ...change,
          version: this.nextVersion(),
        } as CaldavItem;
        this.items.set(itemRef, next);
        return {
          outcome: "done" as const,
          item: { itemRef, uid, version: next.version },
        };
      }
      if (!it)
        return {
          outcome: "already_applied" as const,
          item: { itemRef, uid, version: null },
        };
      if (it.version !== ifMatch) throw new IntegrationError("changed_since");
      this.items.delete(itemRef);
      return {
        outcome: "done" as const,
        item: { itemRef, uid, version: null },
      };
    })();
    if (fault === "lost_reply")
      throw new IntegrationError("upstream_unavailable");
    return answer;
  }

  readonly server = createIntegrationServer({
    declaration: CALDAV_DECLARATION,
    token: DOUBLE_TOKEN,
    // Signed in from the start; the web sign-in is tested in brokk-caldav.
    login: {
      start: () => ({
        state: "logged_in",
        startedAt: new Date(0).toISOString(),
      }),
      get: () => ({ state: "logged_in", startedAt: new Date(0).toISOString() }),
      cancel: () => ({ state: "idle", startedAt: new Date(0).toISOString() }),
    },
    health: () => ({
      state: this.up ? "listening" : "connecting",
      lastExchangeAt: null,
      blockedWrites: 0,
      startedAt: new Date(0).toISOString(),
    }),
    accountHealth: () => ({
      state: this.up ? "listening" : "connecting",
      lastExchangeAt: null,
      blockedWrites: 0,
      startedAt: new Date(0).toISOString(),
    }),
    reads: {
      list_collections: () => {
        if (!this.up) throw new IntegrationError("upstream_unavailable");
        return { collections: DOUBLE_COLLECTIONS };
      },
      get_item: (_account, input) => {
        if (!this.up) throw new IntegrationError("upstream_unavailable");
        const it = this.items.get(String(input["itemRef"]));
        if (!it) throw new IntegrationError("not_found");
        return { item: it };
      },
      events_between: () => ({
        events: [...this.items.values()].filter((i) => i.kind === "event"),
      }),
      busy_on_day: (_account, input) => ({
        date: input["date"],
        busy: [],
        allDay: [],
      }),
      open_tasks: () => ({
        tasks: [...this.items.values()].filter((i) => i.kind === "task"),
      }),
    },
    actions: Object.fromEntries(
      CALDAV_DECLARATION.actions.map((a) => [
        a.name,
        (_account: string, proposalId: string, fields: Input) =>
          this.act(a.name, proposalId, fields) as unknown as ActionResponse,
      ]),
    ),
  });

  /** A client to this double, through `fetch` without a socket. */
  client() {
    return createIntegrationClient({
      baseUrl: "http://caldav.double.test",
      token: DOUBLE_TOKEN,
      integration: "caldav",
      fetch: (input, init) =>
        this.server.handle(new Request(String(input), init)),
    });
  }

  /** CaldavAccess as the proposal code uses it, for the first admin's account. */
  access(settings: Partial<CaldavConfig> = {}): CaldavAccess {
    const client = this.client().forAccount(FIRST_ACCOUNT);
    return {
      read: (name, input) => client.read(name, input),
      action: (name, proposalId, fields) =>
        client.action(name, proposalId, fields),
      settings: {
        url: "http://caldav.double.test",
        apiToken: DOUBLE_TOKEN,
        ...CALDAV_DEFAULTS,
        ...settings,
      },
      reachable: () => this.up,
    };
  }
}
