// brokk's own walk over a view's messages, without the A2UI libraries.

import { describe, expect, it } from "vitest";
import { checkViewMessages } from "../src/index.js";

const surface = {
  version: "v0.9",
  createSurface: { surfaceId: "main", catalogId: "brokk:view:1" },
};
const view = (components: unknown[]) => [
  surface,
  { version: "v0.9", updateComponents: { surfaceId: "main", components } },
];
const reason = (messages: unknown) => {
  const r = checkViewMessages(messages);
  return r.ok ? "ok" : r.reason;
};

describe("checkViewMessages", () => {
  it("accepts Text, List and Table with literal values", () => {
    expect(
      checkViewMessages(
        view([
          { id: "root", component: "List", children: ["t", "tb"] },
          { id: "t", component: "Text", text: "hi", variant: "heading" },
          { id: "tb", component: "Table", columns: ["a"], rows: [["1"]] },
        ]),
      ),
    ).toEqual({ ok: true, components: 3, surfaceId: "main" });
  });

  it("refuses other components, bindings, functions, actions and checks", () => {
    expect(
      reason(
        view([
          { id: "root", component: "Image", url: "https://example.test/a.png" },
        ]),
      ),
    ).toBe("component_not_allowed");
    expect(
      reason(view([{ id: "root", component: "Text", text: { path: "/a" } }])),
    ).toBe("property_not_allowed");
    expect(
      reason(
        view([
          {
            id: "root",
            component: "Text",
            text: { call: "formatString", args: {} },
          },
        ]),
      ),
    ).toBe("function_not_allowed");
    expect(
      reason(
        view([
          {
            id: "root",
            component: "Text",
            text: "a",
            action: { event: { name: "x" } },
          },
        ]),
      ),
    ).toBe("function_not_allowed");
    expect(
      reason(view([{ id: "root", component: "Text", text: "a", checks: [] }])),
    ).toBe("function_not_allowed");
    expect(
      reason(
        view([
          {
            id: "root",
            component: "List",
            children: { componentId: "a", path: "/x" },
          },
        ]),
      ),
    ).toBe("property_not_allowed");
    expect(
      reason([
        ...view([{ id: "root", component: "Text", text: "a" }]),
        {
          version: "v0.9",
          updateDataModel: { surfaceId: "main", path: "/", value: {} },
        },
      ]),
    ).toBe("property_not_allowed");
  });

  it("refuses limits with too_large", () => {
    const texts = Array.from({ length: 301 }, (_, i) => ({
      id: i === 0 ? "root" : `t${i}`,
      component: "Text",
      text: "x",
    }));
    expect(reason(view(texts))).toBe("too_large");
    const cols = Array.from({ length: 13 }, (_, i) => `c${i}`);
    expect(
      reason(
        view([{ id: "root", component: "Table", columns: cols, rows: [] }]),
      ),
    ).toBe("too_large");
    expect(
      reason(
        view([
          {
            id: "root",
            component: "Table",
            columns: ["a", "b"],
            rows: [["x"]],
          },
        ]),
      ),
    ).toBe("too_large");
    const big = Array.from({ length: 16 }, (_, i) => ({
      id: i === 0 ? "root" : `t${i}`,
      component: "Text",
      text: "x".repeat(4000),
    }));
    expect(reason(view(big))).toBe("too_large");
  });

  it("refuses a missing root, a dangling child, no surface and two surfaces", () => {
    expect(reason(view([{ id: "a", component: "Text", text: "x" }]))).toBe(
      "missing_property",
    );
    expect(
      reason(view([{ id: "root", component: "List", children: ["nope"] }])),
    ).toBe("missing_property");
    expect(
      reason([
        {
          version: "v0.9",
          updateComponents: { surfaceId: "main", components: [] },
        },
      ]),
    ).toBe("not_one_surface");
    expect(
      reason([
        surface,
        ...view([{ id: "root", component: "Text", text: "x" }]),
      ]),
    ).toBe("not_one_surface");
    expect(reason("nonsense")).toBe("invalid");
  });
});
