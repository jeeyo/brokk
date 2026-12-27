// catalog.json (read by @a2ui/agent) and the zod component APIs (read by
// @a2ui/web_core and @a2ui/react) accept and refuse the same components.

import { InMemoryCatalogProvider, validatePayload } from "@a2ui/agent";
import { describe, expect, it } from "vitest";
import { ListApi, TableApi, TextApi } from "../src/components.js";
import { VIEW_CATALOG_DOCUMENT, VIEW_CATALOG_ID } from "../src/index.js";

const catalog = new InMemoryCatalogProvider(
  VIEW_CATALOG_DOCUMENT,
  "v0.9",
).load();
const apis = { Text: TextApi, List: ListApi, Table: TableApi } as const;

function byCatalog(component: Record<string, unknown>): boolean {
  const others =
    component.component === "List" && Array.isArray(component.children)
      ? (component.children as unknown[])
          .filter((id) => typeof id === "string")
          .map((id) => ({ id, component: "Text", text: "x" }))
      : [];
  try {
    validatePayload(
      [catalog],
      [
        {
          version: "v0.9",
          createSurface: { surfaceId: "s", catalogId: VIEW_CATALOG_ID },
        },
        {
          version: "v0.9",
          updateComponents: {
            surfaceId: "s",
            components: [{ id: "root", ...component }, ...others],
          },
        },
      ],
    );
    return true;
  } catch {
    return false;
  }
}

function byZod(component: Record<string, unknown>): boolean {
  const { component: type, ...props } = component;
  const api = apis[type as keyof typeof apis];
  return api.schema.safeParse(props).success;
}

const row = (n: number) => Array.from({ length: n }, (_, i) => `c${i}`);
const examples: [string, Record<string, unknown>, boolean][] = [
  ["text", { component: "Text", text: "hello" }, true],
  ["text heading", { component: "Text", text: "h", variant: "heading" }, true],
  ["text caption", { component: "Text", text: "h", variant: "caption" }, true],
  ["text h1", { component: "Text", text: "h", variant: "h1" }, false],
  ["text 4000", { component: "Text", text: "x".repeat(4000) }, true],
  ["text 4001", { component: "Text", text: "x".repeat(4001) }, false],
  ["text binding", { component: "Text", text: { path: "/a" } }, false],
  [
    "text function",
    { component: "Text", text: { call: "formatString", args: {} } },
    false,
  ],
  ["text number", { component: "Text", text: 5 }, false],
  ["text no text", { component: "Text" }, false],
  ["text extra", { component: "Text", text: "a", color: "red" }, false],
  ["text weight", { component: "Text", text: "a", weight: 1 }, false],
  ["list", { component: "List", children: ["a", "b"] }, true],
  [
    "list template",
    { component: "List", children: { componentId: "a", path: "/x" } },
    false,
  ],
  [
    "list direction",
    { component: "List", children: ["a"], direction: "horizontal" },
    false,
  ],
  ["list 201", { component: "List", children: row(201) }, false],
  [
    "table",
    { component: "Table", columns: ["a", "b"], rows: [["1", "2"]] },
    true,
  ],
  ["table 12", { component: "Table", columns: row(12), rows: [] }, true],
  ["table 13", { component: "Table", columns: row(13), rows: [] }, false],
  ["table 0", { component: "Table", columns: [], rows: [] }, false],
  [
    "table 200 rows",
    { component: "Table", columns: ["a"], rows: row(200).map((c) => [c]) },
    true,
  ],
  [
    "table 201 rows",
    { component: "Table", columns: ["a"], rows: row(201).map((c) => [c]) },
    false,
  ],
  [
    "table cell 500",
    { component: "Table", columns: ["a"], rows: [["x".repeat(500)]] },
    true,
  ],
  [
    "table cell 501",
    { component: "Table", columns: ["a"], rows: [["x".repeat(501)]] },
    false,
  ],
  [
    "table binding",
    { component: "Table", columns: ["a"], rows: { path: "/r" } },
    false,
  ],
  ["table no rows", { component: "Table", columns: ["a"] }, false],
];

describe("catalog.json and the zod APIs", () => {
  it.each(examples)("agree on %s", (_name, component, expected) => {
    expect(byCatalog(component)).toBe(expected);
    expect(byZod(component)).toBe(expected);
  });
});
