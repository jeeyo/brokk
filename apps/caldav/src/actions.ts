// The six actions and their flows (addendum, "Action flows"). Every flow is
// safe to repeat: a create meets its own item (412, then already_applied),
// a change compares the item with the proposed fields when the version
// moved, and a delete that finds no item is done.
import {
  ACTION_ITEM_KIND,
  CALDAV_ACTIONS,
  IntegrationError,
  brokkItemRef,
  brokkUid,
  type ActionHandler,
  type ActionResponse,
  type CaldavActionItem,
  type CaldavActionName,
  type CaldavItem,
  type CaldavItemKind,
  type Input,
} from "@brokk/integration-api";
import type { CaldavClient } from "./client.js";
import type { Collections } from "./collections.js";
import {
  applyChange,
  buildEvent,
  buildTask,
  type EventDates,
  type ResolvedChange,
} from "./ical.js";
import { checkItemRef } from "./reads.js";
import { fieldsEqual, parseItem } from "./values.js";

export interface ActionDeps {
  client: CaldavClient;
  collections: Collections;
  zone: string;
  now: () => Date;
}

type Answer = ActionResponse<CaldavActionItem>;

function answer(
  outcome: Answer["outcome"],
  itemRef: string,
  uid: string,
  version: string | null,
): ActionResponse {
  const item: CaldavActionItem = { itemRef, uid, version };
  return { outcome, item: { ...item } };
}

const bad = (field?: string) => new IntegrationError("bad_input", field);
const upstream = () => new IntegrationError("upstream_unavailable");

function str(fields: Input, key: string): string | undefined {
  const v = fields[key];
  return typeof v === "string" ? v : undefined;
}

function bool(fields: Input, key: string): boolean | undefined {
  const v = fields[key];
  return typeof v === "boolean" ? v : undefined;
}

// ---------------------------------------------------------------------------
// Field rules (repeated from core's validation, so brokk-caldav never writes
// an impossible item)

function createEventDates(f: Input): EventDates {
  const allDay = bool(f, "allDay");
  if (allDay) {
    if (f["start"] !== undefined) throw bad("start");
    if (f["end"] !== undefined) throw bad("end");
    const startDate = str(f, "startDate");
    if (!startDate) throw bad("startDate");
    const endDate = str(f, "endDate") ?? startDate;
    if (endDate < startDate) throw bad("endDate");
    return { allDay: true, startDate, endDate };
  }
  if (f["startDate"] !== undefined) throw bad("startDate");
  if (f["endDate"] !== undefined) throw bad("endDate");
  const start = str(f, "start");
  const end = str(f, "end");
  if (!start) throw bad("start");
  if (!end) throw bad("end");
  if (Date.parse(end) <= Date.parse(start)) throw bad("end");
  return { allDay: false, start, end };
}

const DATE_KEYS = ["allDay", "start", "end", "startDate", "endDate"];

function changedEventDates(f: Input, cur: CaldavItem): EventDates | undefined {
  if (!DATE_KEYS.some((k) => f[k] !== undefined)) return undefined;
  const allDay = bool(f, "allDay") ?? cur.allDay ?? false;
  if (allDay) {
    if (f["start"] !== undefined) throw bad("start");
    if (f["end"] !== undefined) throw bad("end");
    const given = str(f, "startDate");
    const startDate = given ?? (cur.allDay ? cur.startDate : null);
    if (!startDate) throw bad("startDate");
    const endDate =
      str(f, "endDate") ??
      (given !== undefined || !cur.allDay
        ? startDate
        : (cur.endDate ?? startDate));
    if (endDate < startDate) throw bad("endDate");
    return { allDay: true, startDate, endDate };
  }
  if (f["startDate"] !== undefined) throw bad("startDate");
  if (f["endDate"] !== undefined) throw bad("endDate");
  const timed = cur.allDay === false && cur.start && cur.end;
  const start = str(f, "start") ?? (timed ? cur.start : null);
  if (!start) throw bad("start");
  let end = str(f, "end");
  if (end === undefined && timed && cur.start && cur.end) {
    // Only the start moved: keep the length.
    end = new Date(
      Date.parse(start) + (Date.parse(cur.end) - Date.parse(cur.start)),
    ).toISOString();
  }
  if (!end) throw bad("end");
  if (Date.parse(end) <= Date.parse(start)) throw bad("end");
  return { allDay: false, start, end };
}

function changedTitle(f: Input): string | undefined {
  const title = str(f, "title");
  if (title !== undefined && title.trim() === "") throw bad("title");
  return title;
}

function resolveChange(
  kind: CaldavItemKind,
  f: Input,
  cur: CaldavItem,
): ResolvedChange {
  const change: ResolvedChange = {};
  const title = changedTitle(f);
  if (title !== undefined) change.title = title;
  const notes = str(f, "notes");
  if (notes !== undefined) change.notes = notes;
  if (kind === "event") {
    const location = str(f, "location");
    if (location !== undefined) change.location = location;
    const dates = changedEventDates(f, cur);
    if (dates) change.dates = dates;
  } else {
    const due = str(f, "due");
    const dueDate = str(f, "dueDate");
    if (due !== undefined && dueDate !== undefined) throw bad("dueDate");
    if (due !== undefined) change.due = { due };
    if (dueDate !== undefined) change.due = { dueDate };
    const completed = bool(f, "completed");
    if (completed !== undefined) change.completed = completed;
  }
  if (Object.keys(change).length === 0) throw bad();
  return change;
}

// ---------------------------------------------------------------------------
// Flows

/**
 * The actions, each for the account it is called for: `depsFor` gives that
 * account's client and collections (and throws not_logged_in when it has
 * no sign-in).
 */
export function createActions(
  depsFor: (account: string) => ActionDeps,
): Record<CaldavActionName, ActionHandler> {
  return Object.fromEntries(
    CALDAV_ACTIONS.map((name) => [
      name,
      (account: string, proposalId: string, fields: Input) =>
        actionsFor(depsFor(account))[name](proposalId, fields),
    ]),
  ) as Record<CaldavActionName, ActionHandler>;
}

type AccountAction = (
  proposalId: string,
  fields: Input,
) => Promise<ActionResponse> | ActionResponse;

function actionsFor(deps: ActionDeps): Record<CaldavActionName, AccountAction> {
  const { client, collections, zone } = deps;

  /** The item path, checked to be inside brokk's collection for the kind. */
  function target(kind: CaldavItemKind, fields: Input) {
    const ref = checkItemRef(fields["itemRef"], collections.owner);
    if (ref.collection !== collections.writableFor(kind)) throw bad("itemRef");
    const ifMatch = str(fields, "ifMatch");
    if (!ifMatch) throw bad("ifMatch");
    return { ...ref, ifMatch };
  }

  async function read(itemRef: string, collection: string) {
    const got = await client.get(itemRef);
    if (got.status === 404) return null;
    if (got.status !== 200) throw upstream();
    const parsed = parseItem(got.text, {
      itemRef,
      collection,
      version: got.etag,
      zone,
    });
    if (!parsed) throw new IntegrationError("internal");
    return { ...parsed, text: got.text, etag: got.etag };
  }

  async function create(
    kind: CaldavItemKind,
    proposalId: string,
    fields: Input,
  ): Promise<ActionResponse> {
    const collection = str(fields, "collection")?.replace(/^\/+|\/+$/g, "");
    if (collection !== collections.writableFor(kind)) throw bad("collection");
    const now = deps.now();
    const title = str(fields, "title") ?? "";
    if (title.trim() === "") throw bad("title");
    const notes = str(fields, "notes");
    let text: string;
    if (kind === "event") {
      const dates = createEventDates(fields);
      const location = str(fields, "location");
      text = buildEvent(
        proposalId,
        {
          title,
          ...dates,
          ...(location !== undefined ? { location } : {}),
          ...(notes !== undefined ? { notes } : {}),
        },
        zone,
        now,
      );
    } else {
      const due = str(fields, "due");
      const dueDate = str(fields, "dueDate");
      if (due !== undefined && dueDate !== undefined) throw bad("dueDate");
      text = buildTask(
        proposalId,
        {
          title,
          ...(due !== undefined ? { due } : {}),
          ...(dueDate !== undefined ? { dueDate } : {}),
          ...(notes !== undefined ? { notes } : {}),
        },
        zone,
        now,
      );
    }
    const uid = brokkUid(proposalId);
    const itemRef = brokkItemRef(collection, proposalId);
    const res = await client.create(collection, `${uid}.ics`, text);
    if (res.status === 201 || res.status === 204 || res.status === 200) {
      const etag = res.headers.get("etag");
      const version = etag ?? (await read(itemRef, collection))?.etag ?? null;
      return answer("done", itemRef, uid, version);
    }
    if (res.status === 412) {
      const existing = await read(itemRef, collection);
      if (!existing) throw upstream();
      if (existing.uid !== uid) throw new IntegrationError("internal");
      return answer("already_applied", itemRef, uid, existing.etag);
    }
    if (res.status === 409) throw new IntegrationError("internal");
    throw upstream();
  }

  /** The step-2 comparison: equal is already_applied, different is changed_since. */
  function compare(
    fields: Input,
    current: { item: CaldavItem; uid: string | null; etag: string | null },
    itemRef: string,
  ): ActionResponse {
    if (fieldsEqual(fields, current.item)) {
      return answer(
        "already_applied",
        itemRef,
        current.uid ?? "",
        current.etag,
      );
    }
    throw new IntegrationError("changed_since");
  }

  async function change(
    kind: CaldavItemKind,
    fields: Input,
  ): Promise<ActionResponse> {
    const { itemRef, collection, ifMatch } = target(kind, fields);
    const current = await read(itemRef, collection);
    if (!current) throw new IntegrationError("not_found");
    if (current.item.kind !== kind) throw bad("itemRef");
    if (current.etag !== ifMatch) return compare(fields, current, itemRef);
    const resolved = resolveChange(kind, fields, current.item);
    const text = applyChange(current.text, kind, resolved, zone, deps.now());
    const res = await client.update(itemRef, text, ifMatch);
    if (res.status === 200 || res.status === 201 || res.status === 204) {
      const version =
        res.headers.get("etag") ??
        (await read(itemRef, collection))?.etag ??
        null;
      return answer("done", itemRef, current.uid ?? "", version);
    }
    if (res.status === 412) {
      const again = await read(itemRef, collection);
      if (!again) throw new IntegrationError("not_found");
      return compare(fields, again, itemRef);
    }
    if (res.status === 404) throw new IntegrationError("not_found");
    throw upstream();
  }

  async function remove(
    kind: CaldavItemKind,
    fields: Input,
  ): Promise<ActionResponse> {
    const { itemRef, collection, ifMatch } = target(kind, fields);
    const uid = itemRef
      .slice(itemRef.lastIndexOf("/") + 1)
      .replace(/\.ics$/, "");
    const res = await client.remove(itemRef, ifMatch);
    if (res.status === 200 || res.status === 204) {
      return answer("done", itemRef, uid, null);
    }
    if (res.status === 404) {
      return answer("already_applied", itemRef, uid, null);
    }
    if (res.status === 412) {
      const again = await read(itemRef, collection);
      if (!again) return answer("already_applied", itemRef, uid, null);
      throw new IntegrationError("changed_since");
    }
    throw upstream();
  }

  const kindOf = (name: CaldavActionName) => ACTION_ITEM_KIND[name];
  return {
    create_event: (p, f) => create(kindOf("create_event"), p, f),
    create_task: (p, f) => create(kindOf("create_task"), p, f),
    change_event: (_p, f) => change(kindOf("change_event"), f),
    change_task: (_p, f) => change(kindOf("change_task"), f),
    delete_event: (_p, f) => remove(kindOf("delete_event"), f),
    delete_task: (_p, f) => remove(kindOf("delete_task"), f),
  };
}
