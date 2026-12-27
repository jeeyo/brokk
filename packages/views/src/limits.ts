// The restricted view catalog's names and limits, shared by brokk-core (which
// checks a view) and the web UI (which draws one). Phase 6 addendum, "The
// restricted catalog".

export const VIEW_CATALOG_ID = "brokk:view:1";
export const VIEW_PROTOCOL_VERSION = "v0.9";
export const VIEW_FORMAT = "a2ui-v0.9-express";
export const VIEW_FORMATS = ["a2ui-v0.9-express"] as const;
export type ViewFormat = (typeof VIEW_FORMATS)[number];

export const VIEW_COMPONENTS = ["Text", "List", "Table"] as const;
export type ViewComponentType = (typeof VIEW_COMPONENTS)[number];

export const TEXT_VARIANTS = ["heading", "body", "caption"] as const;
export type TextVariant = (typeof TEXT_VARIANTS)[number];

/** Every limit of a view. Constants, not settings. */
export const VIEW_LIMITS = {
  /** `view_render`'s `title`. */
  titleMax: 120,
  /** `view_render`'s `express`. */
  expressMax: 30_000,
  /** `Text.text`. */
  textMax: 4_000,
  /** `List.children`. */
  listChildrenMax: 200,
  tableColumnsMin: 1,
  tableColumnsMax: 12,
  tableRowsMax: 200,
  /** Each table heading and cell. */
  cellMax: 500,
  /** Components in one view. */
  componentsMax: 300,
  /** Characters of text in one view: every text, heading and cell. */
  totalTextMax: 60_000,
} as const;

/** The reasons `view_render` gives, written `view_invalid:<reason>`. */
export const VIEW_REASONS = [
  "syntax",
  "component_not_allowed",
  "property_not_allowed",
  "missing_property",
  "function_not_allowed",
  "too_large",
  "text_outside",
  "not_one_surface",
  "invalid",
] as const;
export type ViewReason = (typeof VIEW_REASONS)[number];

/** The properties each component may hold, beside `id` and `component`. */
export const VIEW_PROPERTIES: Record<ViewComponentType, readonly string[]> = {
  Text: ["text", "variant"],
  List: ["children"],
  Table: ["columns", "rows"],
};

/** The properties each component must hold. */
export const VIEW_REQUIRED: Record<ViewComponentType, readonly string[]> = {
  Text: ["text"],
  List: ["children"],
  Table: ["columns", "rows"],
};
