// What brokk-caldav, its in-process doubles and brokk-core share about the
// calendar server: the declaration, the read results, the item shape and
// the action answers.
import {
  INTERFACE_VERSION,
  type ActionDescription,
  type CapabilityDeclaration,
  type FieldSpecs,
  type ReadDescription,
} from "./types.js";

export const CALDAV_INTEGRATION = "caldav";

/** The capabilities written to the `integrations` row by migration 0006. */
export const CALDAV_CAPABILITIES = ["read", "action"] as const;

// ---------------------------------------------------------------------------
// Limits

/** Longest item path brokk accepts (`itemRef`). */
export const ITEM_REF_MAX = 300;
/** Longest version (ETag) brokk accepts (`ifMatch`). */
export const VERSION_MAX = 300;
/** Longest collection id (`collection`). */
export const COLLECTION_MAX = 300;
export const TITLE_MAX = 200;
export const LOCATION_MAX = 200;
export const NOTES_MAX = 4000;
/** `notes` is cut to this many characters in list results; `get_item` returns it whole. */
export const LIST_NOTES_MAX = 2000;
/** `events_between`: `to` at most this many days after `from`. */
export const EVENTS_WINDOW_MAX_DAYS = 62;
/** `open_tasks`: `limit` from 1 to this. */
export const OPEN_TASKS_MAX = 200;

// ---------------------------------------------------------------------------
// Names

export const CALDAV_READS = [
  "list_collections",
  "events_between",
  "busy_on_day",
  "open_tasks",
  "get_item",
] as const;
export type CaldavReadName = (typeof CALDAV_READS)[number];

export const CALDAV_ACTIONS = [
  "create_event",
  "change_event",
  "delete_event",
  "create_task",
  "change_task",
  "delete_task",
] as const;
export type CaldavActionName = (typeof CALDAV_ACTIONS)[number];

/** The item kind each action writes. */
export const ACTION_ITEM_KIND: Readonly<
  Record<CaldavActionName, CaldavItemKind>
> = {
  create_event: "event",
  change_event: "event",
  delete_event: "event",
  create_task: "task",
  change_task: "task",
  delete_task: "task",
};

// ---------------------------------------------------------------------------
// Field specs

const str = (max: number, required = false) =>
  ({ type: "string", required, max }) as const;

const itemTarget = {
  itemRef: str(ITEM_REF_MAX, true),
  ifMatch: str(VERSION_MAX, true),
} as const;

/** The fields of `create_event`, as the action declares them. */
export const CREATE_EVENT_FIELDS: FieldSpecs = {
  collection: str(COLLECTION_MAX, true),
  title: str(TITLE_MAX, true),
  allDay: { type: "boolean", required: true },
  start: { type: "timestamp", required: false },
  end: { type: "timestamp", required: false },
  startDate: { type: "date", required: false },
  endDate: { type: "date", required: false },
  location: str(LOCATION_MAX),
  notes: str(NOTES_MAX),
};

export const CHANGE_EVENT_FIELDS: FieldSpecs = {
  ...itemTarget,
  title: str(TITLE_MAX),
  allDay: { type: "boolean", required: false },
  start: { type: "timestamp", required: false },
  end: { type: "timestamp", required: false },
  startDate: { type: "date", required: false },
  endDate: { type: "date", required: false },
  location: str(LOCATION_MAX),
  notes: str(NOTES_MAX),
};

export const CREATE_TASK_FIELDS: FieldSpecs = {
  collection: str(COLLECTION_MAX, true),
  title: str(TITLE_MAX, true),
  due: { type: "timestamp", required: false },
  dueDate: { type: "date", required: false },
  notes: str(NOTES_MAX),
};

export const CHANGE_TASK_FIELDS: FieldSpecs = {
  ...itemTarget,
  title: str(TITLE_MAX),
  due: { type: "timestamp", required: false },
  dueDate: { type: "date", required: false },
  notes: str(NOTES_MAX),
  completed: { type: "boolean", required: false },
};

export const DELETE_FIELDS: FieldSpecs = { ...itemTarget };

const read = (
  name: CaldavReadName,
  input: FieldSpecs,
  watch?: ReadDescription["watch"],
): ReadDescription => ({
  name,
  input,
  output: "json",
  ...(watch === undefined ? {} : { watch }),
});
const action = (
  name: CaldavActionName,
  input: FieldSpecs,
): ActionDescription => ({ name, input, output: "json" });

/** What brokk-caldav answers on GET /v1/capabilities. */
export const CALDAV_DECLARATION: CapabilityDeclaration = {
  integration: CALDAV_INTEGRATION,
  title: "Calendar",
  description:
    "Your calendar server. Bots read your events and tasks, and add their own only when you approve.",
  interfaceVersion: INTERFACE_VERSION,
  capabilities: CALDAV_CAPABILITIES,
  reads: [
    read("list_collections", {}),
    read(
      "events_between",
      {
        from: { type: "date", required: true },
        to: { type: "date", required: true },
        collection: str(COLLECTION_MAX),
      },
      // The instances of a recurring event share an itemRef.
      { list: "events", key: ["itemRef", "start", "startDate"] },
    ),
    read("busy_on_day", { date: { type: "date", required: true } }),
    read(
      "open_tasks",
      {
        collection: str(COLLECTION_MAX),
        limit: { type: "integer", required: true, max: OPEN_TASKS_MAX },
      },
      { list: "tasks", key: ["itemRef"] },
    ),
    read("get_item", { itemRef: str(ITEM_REF_MAX, true) }),
  ],
  actions: [
    action("create_event", CREATE_EVENT_FIELDS),
    action("change_event", CHANGE_EVENT_FIELDS),
    action("delete_event", DELETE_FIELDS),
    action("create_task", CREATE_TASK_FIELDS),
    action("change_task", CHANGE_TASK_FIELDS),
    action("delete_task", DELETE_FIELDS),
  ],
  purge: false,
  login: "password",
};

// ---------------------------------------------------------------------------
// Results

export type CaldavItemKind = "event" | "task";
export type CollectionKind = "events" | "tasks" | "both";

/** One entry of `list_collections`. */
export interface CaldavCollection {
  /** The path under the server, for example `owner/brokk-events`. */
  id: string;
  /** The display name, else the last path segment. */
  name: string;
  kind: CollectionKind;
  /** True for brokk's two collections. */
  brokk: boolean;
  /** True only for brokk's two collections. */
  writable: boolean;
}

/**
 * One event or task. Absent fields are null. Times are ISO 8601 in UTC
 * (`…Z`); dates are YYYY-MM-DD in the calendar's own day.
 */
export interface CaldavItem {
  /** The item's path, for example `owner/brokk-events/brokk-<uuid>.ics`. */
  itemRef: string;
  /** The proposal id for items brokk created (`X-BROKK-PROPOSAL`), else null. */
  brokkItemId: string | null;
  /** The collection id, for example `owner/brokk-events`. */
  collection: string;
  kind: CaldavItemKind;
  title: string | null;
  /** Events only; null for a task. */
  allDay: boolean | null;
  /** Timed events: start and end instants. */
  start: string | null;
  end: string | null;
  /** All-day events: first and last day (inclusive). */
  startDate: string | null;
  endDate: string | null;
  /** Tasks: a due instant, or a due day. */
  due: string | null;
  dueDate: string | null;
  /** Tasks only; null for an event. */
  completed: boolean | null;
  location: string | null;
  /** Cut at LIST_NOTES_MAX in lists; whole in `get_item`. */
  notes: string | null;
  /** True when the item has RRULE or RDATE. In `events_between`, each instance is one entry. */
  recurring: boolean;
  /** The ETag. Null only when the server gave none. */
  version: string | null;
}

export interface ListCollectionsResult {
  collections: CaldavCollection[];
}
export interface EventsBetweenResult {
  events: CaldavItem[];
}
export interface BusyOnDayResult {
  date: string;
  busy: {
    from: string;
    to: string;
    title: string | null;
    collection: string;
  }[];
  allDay: { title: string | null; collection: string }[];
}
export interface OpenTasksResult {
  tasks: CaldavItem[];
}
export interface GetItemResult {
  item: CaldavItem;
}

/**
 * The `item` of every action answer. `version` is the ETag after the write,
 * or null for a delete (and when the server gave none).
 */
export interface CaldavActionItem {
  itemRef: string;
  uid: string;
  version: string | null;
}

// ---------------------------------------------------------------------------
// Item names

/** `brokk-<proposal id>`: the UID of an item brokk creates. */
export function brokkUid(proposalId: string): string {
  return `brokk-${proposalId}`;
}

/** `<collection>/brokk-<proposal id>.ics`: the path of an item brokk creates. */
export function brokkItemRef(collection: string, proposalId: string): string {
  return `${collection}/${brokkUid(proposalId)}.ics`;
}

/** The collection id of an item path: everything before the last `/`. */
export function collectionOf(itemRef: string): string {
  const i = itemRef.lastIndexOf("/");
  return i < 0 ? "" : itemRef.slice(0, i);
}
