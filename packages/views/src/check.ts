// brokk's own check of a view's A2UI messages. It does not depend on the A2UI
// libraries: it walks the plain JSON. brokk-core runs it after the library's
// checks (step 5 of "The render tool"), and also on the library's compiled
// messages when the library refused them, to name the reason. It never
// returns or quotes the text it walks.

import {
  TEXT_VARIANTS,
  VIEW_CATALOG_ID,
  VIEW_COMPONENTS,
  VIEW_LIMITS,
  VIEW_PROPERTIES,
  VIEW_PROTOCOL_VERSION,
  VIEW_REQUIRED,
  type ViewComponentType,
  type ViewReason,
} from "./limits.js";

export interface ViewComponent {
  id: string;
  component: ViewComponentType;
  [property: string]: unknown;
}

export type ViewCheck =
  | { ok: true; components: number; surfaceId: string }
  | { ok: false; reason: ViewReason };

type Issue = { reason: ViewReason; rank: number };

// When a view has several problems, the most specific one is the answer:
// a foreign component first, then a function or a binding, then a missing
// property, then a limit; `invalid` last.
const RANK: Record<ViewReason, number> = {
  component_not_allowed: 0,
  function_not_allowed: 1,
  property_not_allowed: 2,
  missing_property: 3,
  not_one_surface: 4,
  too_large: 5,
  syntax: 6,
  text_outside: 7,
  invalid: 8,
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What a non-literal value inside a property is: a binding, a function, an action. */
function classifyObject(value: Record<string, unknown>): ViewReason {
  if ("call" in value || "event" in value || "functionCall" in value) {
    return "function_not_allowed";
  }
  if ("path" in value) return "property_not_allowed";
  if ("componentId" in value) return "property_not_allowed"; // a list template
  return "invalid";
}

/** Looks for any object (binding, function call, action, check) inside a value. */
function findObject(value: unknown): ViewReason | null {
  if (isObject(value)) return classifyObject(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findObject(item);
      if (found) return found;
    }
  }
  return null;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === "string")
  );
}

/**
 * Checks the messages of one view. Only `createSurface` (exactly one, for
 * brokk's catalog) and `updateComponents` for that surface are allowed;
 * every component is a `Text`, `List` or `Table` whose properties are
 * literals within the limits.
 */
export function checkViewMessages(messages: unknown): ViewCheck {
  const issues: Issue[] = [];
  const add = (reason: ViewReason) =>
    issues.push({ reason, rank: RANK[reason] });
  const result = walk(messages, add);
  issues.sort((a, b) => a.rank - b.rank);
  const first = issues[0];
  if (first) return { ok: false, reason: first.reason };
  if (!result) return { ok: false, reason: "invalid" };
  return { ok: true, ...result };
}

function walk(
  messages: unknown,
  add: (reason: ViewReason) => void,
): { components: number; surfaceId: string } | null {
  if (!Array.isArray(messages) || messages.length === 0) {
    add("invalid");
    return null;
  }
  let surfaceId: string | null = null;
  let surfaces = 0;
  const components: Record<string, unknown>[] = [];
  for (const message of messages) {
    if (!isObject(message) || message.version !== VIEW_PROTOCOL_VERSION) {
      add("invalid");
      continue;
    }
    const keys = Object.keys(message).filter((key) => key !== "version");
    const kind = keys[0];
    if (keys.length !== 1 || kind === undefined) {
      add("invalid");
      continue;
    }
    const body = message[kind];
    if (kind === "createSurface") {
      surfaces += 1;
      if (!isObject(body) || typeof body.surfaceId !== "string") {
        add("invalid");
        continue;
      }
      if (body.catalogId !== VIEW_CATALOG_ID) add("component_not_allowed");
      for (const key of Object.keys(body)) {
        if (key !== "surfaceId" && key !== "catalogId")
          add("property_not_allowed");
      }
      surfaceId = body.surfaceId;
    } else if (kind === "updateComponents") {
      if (!isObject(body) || !Array.isArray(body.components)) {
        add("invalid");
        continue;
      }
      for (const key of Object.keys(body)) {
        if (key !== "surfaceId" && key !== "components")
          add("property_not_allowed");
      }
      if (surfaceId !== null && body.surfaceId !== surfaceId)
        add("not_one_surface");
      for (const component of body.components) {
        if (isObject(component)) components.push(component);
        else add("invalid");
      }
    } else if (kind === "updateDataModel") {
      // Data for bindings; a view has none.
      add("property_not_allowed");
    } else {
      add("invalid");
    }
  }
  if (surfaces !== 1 || surfaceId === null) {
    add("not_one_surface");
    return null;
  }

  if (components.length > VIEW_LIMITS.componentsMax) add("too_large");
  const ids = new Set<string>();
  let textChars = 0;
  for (const component of components) {
    const type = component.component;
    if (typeof component.id !== "string" || component.id === "") {
      add("missing_property");
      continue;
    }
    if (ids.has(component.id)) add("invalid");
    ids.add(component.id);
    if (
      typeof type !== "string" ||
      !(VIEW_COMPONENTS as readonly string[]).includes(type)
    ) {
      add("component_not_allowed");
      continue;
    }
    const viewType = type as ViewComponentType;
    const allowed = VIEW_PROPERTIES[viewType];
    for (const [key, value] of Object.entries(component)) {
      if (key === "id" || key === "component") continue;
      if (key === "checks") {
        add("function_not_allowed");
        continue;
      }
      if (key === "action") {
        add("function_not_allowed");
        continue;
      }
      if (!allowed.includes(key)) {
        add("property_not_allowed");
        continue;
      }
      const found = findObject(value);
      if (found) add(found);
    }
    for (const key of VIEW_REQUIRED[viewType]) {
      if (!(key in component)) add("missing_property");
    }
    textChars += checkComponent(viewType, component, add);
  }
  if (textChars > VIEW_LIMITS.totalTextMax) add("too_large");
  if (!ids.has("root")) add("missing_property");
  for (const component of components) {
    if (component.component === "List" && isStringArray(component.children)) {
      for (const child of component.children) {
        if (!ids.has(child)) add("missing_property");
      }
    }
  }
  return { components: components.length, surfaceId };
}

/** Checks one component's values and limits; answers its characters of text. */
function checkComponent(
  type: ViewComponentType,
  component: Record<string, unknown>,
  add: (reason: ViewReason) => void,
): number {
  if (type === "Text") {
    const { text, variant } = component;
    if (typeof text !== "string") {
      if (text !== undefined && !isObject(text)) add("invalid");
      return 0;
    }
    if (text.length > VIEW_LIMITS.textMax) add("too_large");
    if (
      variant !== undefined &&
      !isObject(variant) &&
      !(
        typeof variant === "string" &&
        (TEXT_VARIANTS as readonly string[]).includes(variant)
      )
    ) {
      add("invalid");
    }
    return text.length;
  }
  if (type === "List") {
    const { children } = component;
    if (!isStringArray(children)) {
      if (children !== undefined && findObject(children) === null)
        add("invalid");
      return 0;
    }
    if (children.length > VIEW_LIMITS.listChildrenMax) add("too_large");
    return 0;
  }
  const { columns, rows } = component;
  let chars = 0;
  if (isStringArray(columns)) {
    if (
      columns.length < VIEW_LIMITS.tableColumnsMin ||
      columns.length > VIEW_LIMITS.tableColumnsMax
    ) {
      add("too_large");
    }
    for (const column of columns) {
      if (column.length > VIEW_LIMITS.cellMax) add("too_large");
      chars += column.length;
    }
  } else if (columns !== undefined && findObject(columns) === null) {
    add("invalid");
  }
  if (Array.isArray(rows)) {
    if (rows.length > VIEW_LIMITS.tableRowsMax) add("too_large");
    for (const row of rows) {
      if (!isStringArray(row)) {
        if (findObject(row) === null) add("invalid");
        continue;
      }
      if (isStringArray(columns) && row.length !== columns.length)
        add("too_large");
      for (const cell of row) {
        if (cell.length > VIEW_LIMITS.cellMax) add("too_large");
        chars += cell.length;
      }
    }
  } else if (rows !== undefined && findObject(rows) === null) {
    add("invalid");
  }
  return chars;
}

/** The components of checked messages, in the order they were sent. */
export function viewComponents(messages: unknown): ViewComponent[] {
  const out: ViewComponent[] = [];
  if (!Array.isArray(messages)) return out;
  for (const message of messages) {
    if (isObject(message) && isObject(message.updateComponents)) {
      const list = message.updateComponents.components;
      if (Array.isArray(list)) {
        for (const component of list) {
          if (isObject(component)) out.push(component as ViewComponent);
        }
      }
    }
  }
  return out;
}
