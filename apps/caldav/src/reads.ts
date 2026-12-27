// The read queries brokk-caldav answers (addendum, "Declaration").
import {
  CALDAV_READS,
  EVENTS_WINDOW_MAX_DAYS,
  IntegrationError,
  LIST_NOTES_MAX,
  type BusyOnDayResult,
  type CaldavItem,
  type CaldavReadName,
  type EventsBetweenResult,
  type GetItemResult,
  type Input,
  type ListCollectionsResult,
  type OpenTasksResult,
  type ReadHandler,
} from "@brokk/integration-api";
import { decodePath, type CaldavClient } from "./client.js";
import type { Collections } from "./collections.js";
import { eventsInWindow, parseItem, statusOf } from "./values.js";
import { addDays, dayStart, daysBetween } from "./zone.js";

export interface ReadDeps {
  client: CaldavClient;
  collections: Collections;
  zone: string;
}

/** Checks an item path: `<owner>/<collection>/<name>`. Returns it decoded and its collection. */
export function checkItemRef(
  itemRef: unknown,
  owner: string,
): { itemRef: string; collection: string } {
  if (typeof itemRef !== "string") {
    throw new IntegrationError("bad_input", "itemRef");
  }
  const s = decodePath(itemRef);
  if (
    s.length !== 3 ||
    s[0] !== owner ||
    s.some((x) => x === "." || x === ".." || x.includes("/"))
  ) {
    throw new IntegrationError("bad_input", "itemRef");
  }
  return { itemRef: s.join("/"), collection: `${s[0]}/${s[1]}` };
}

function startKey(item: CaldavItem, zone: string): number {
  if (item.start) return Date.parse(item.start);
  if (item.startDate) return dayStart(item.startDate, zone);
  return Number.POSITIVE_INFINITY;
}

function dueKey(item: CaldavItem, zone: string): number {
  if (item.due) return Date.parse(item.due);
  if (item.dueDate) return dayStart(item.dueDate, zone);
  return Number.POSITIVE_INFINITY;
}

async function eventsIn(
  deps: ReadDeps,
  fromMs: number,
  toMs: number,
  only?: string,
): Promise<CaldavItem[]> {
  const ids = await deps.collections.readable("event", only);
  const range = {
    start: new Date(fromMs).toISOString(),
    end: new Date(toMs).toISOString(),
  };
  const out: CaldavItem[] = [];
  for (const id of ids) {
    for (const o of await deps.client.objects(id, "VEVENT", range)) {
      out.push(
        ...eventsInWindow(
          o.data,
          {
            itemRef: o.itemRef,
            collection: id,
            version: o.etag,
            zone: deps.zone,
          },
          fromMs,
          toMs,
        ),
      );
    }
  }
  return out.sort(
    (a, b) =>
      startKey(a, deps.zone) - startKey(b, deps.zone) ||
      a.itemRef.localeCompare(b.itemRef),
  );
}

/**
 * The reads, each for the account it is called for: `depsFor` gives that
 * account's client and collections (and throws not_logged_in when it has
 * no sign-in).
 */
export function createReads(
  depsFor: (account: string) => ReadDeps,
): Record<CaldavReadName, ReadHandler> {
  return Object.fromEntries(
    CALDAV_READS.map((name) => [
      name,
      (account: string, input: Input) =>
        readsFor(depsFor(account))[name](input),
    ]),
  ) as Record<CaldavReadName, ReadHandler>;
}

function readsFor(
  deps: ReadDeps,
): Record<CaldavReadName, (input: Input) => Promise<unknown>> {
  const { client, collections, zone } = deps;
  return {
    async list_collections(): Promise<ListCollectionsResult> {
      return { collections: await collections.list() };
    },

    async events_between(input: Input): Promise<EventsBetweenResult> {
      const from = String(input["from"]);
      const to = String(input["to"]);
      const span = daysBetween(from, to);
      if (span < 0 || span > EVENTS_WINDOW_MAX_DAYS) {
        throw new IntegrationError("bad_input", "to");
      }
      const collection =
        typeof input["collection"] === "string"
          ? input["collection"]
          : undefined;
      return {
        events: await eventsIn(
          deps,
          dayStart(from, zone),
          dayStart(addDays(to, 1), zone),
          collection,
        ),
      };
    },

    async busy_on_day(input: Input): Promise<BusyOnDayResult> {
      const date = String(input["date"]);
      const events = await eventsIn(
        deps,
        dayStart(date, zone),
        dayStart(addDays(date, 1), zone),
      );
      const result: BusyOnDayResult = { date, busy: [], allDay: [] };
      for (const e of events) {
        if (e.allDay) {
          result.allDay.push({ title: e.title, collection: e.collection });
        } else if (e.start && e.end) {
          result.busy.push({
            from: e.start,
            to: e.end,
            title: e.title,
            collection: e.collection,
          });
        }
      }
      return result;
    },

    async open_tasks(input: Input): Promise<OpenTasksResult> {
      const limit = Number(input["limit"]);
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new IntegrationError("bad_input", "limit");
      }
      const only =
        typeof input["collection"] === "string"
          ? input["collection"]
          : undefined;
      const tasks: CaldavItem[] = [];
      for (const id of await collections.readable("task", only)) {
        for (const o of await client.objects(id, "VTODO")) {
          const status = statusOf(o.data);
          if (status === "COMPLETED" || status === "CANCELLED") continue;
          const parsed = parseItem(
            o.data,
            {
              itemRef: o.itemRef,
              collection: id,
              version: o.etag,
              zone,
            },
            LIST_NOTES_MAX,
          );
          if (parsed && parsed.item.kind === "task") tasks.push(parsed.item);
        }
      }
      tasks.sort(
        (a, b) =>
          dueKey(a, zone) - dueKey(b, zone) ||
          (a.title ?? "").localeCompare(b.title ?? "") ||
          a.itemRef.localeCompare(b.itemRef),
      );
      return { tasks: tasks.slice(0, limit) };
    },

    async get_item(input: Input): Promise<GetItemResult> {
      const { itemRef, collection } = checkItemRef(
        input["itemRef"],
        collections.owner,
      );
      const got = await client.get(itemRef);
      if (got.status === 404) throw new IntegrationError("not_found");
      if (got.status !== 200) {
        throw new IntegrationError("upstream_unavailable");
      }
      const parsed = parseItem(got.text, {
        itemRef,
        collection,
        version: got.etag,
        zone,
      });
      if (!parsed) throw new IntegrationError("not_found");
      return { item: parsed.item };
    },
  };
}
