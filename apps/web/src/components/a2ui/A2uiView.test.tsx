// @vitest-environment happy-dom
//
// A stored view is processed with brokk's catalog only and drawn with
// brokk's components: a link in a Text is plain text with no <a>; anything
// else is "This view could not be drawn.", never an exception.

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { A2uiView, processView, type ViewData } from "../A2uiView";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const LINK = "See [site](https://example.test) and https://example.test/x";

const messages = [
  {
    version: "v0.9",
    createSurface: { surfaceId: "main", catalogId: "brokk:view:1" },
  },
  {
    version: "v0.9",
    updateComponents: {
      surfaceId: "main",
      components: [
        { id: "root", component: "List", children: ["h", "t", "tb"] },
        { id: "h", component: "Text", text: "แผนสัปดาห์นี้", variant: "heading" },
        { id: "t", component: "Text", text: LINK },
        {
          id: "tb",
          component: "Table",
          columns: ["วัน", "แผน"],
          rows: [["เสาร์ 21 พ.ย.", "ตลาดนัด"]],
        },
      ],
    },
  },
];

const view: ViewData = {
  id: "v1",
  title: "Plans",
  format: "a2ui-v0.9-express",
  catalogId: "brokk:view:1",
  messages,
};

let container: HTMLElement | undefined;
afterEach(() => {
  container?.remove();
  container = undefined;
});

async function draw(v: ViewData): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<A2uiView view={v} />);
  });
  // The surface draws its nodes after the first commit.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return container;
}

describe("A2uiView", () => {
  it("draws Text, List and Table with links as plain text", async () => {
    const el = await draw(view);
    const text = el.textContent ?? "";
    expect(text).toContain("Plans");
    expect(text).toContain("แผนสัปดาห์นี้");
    expect(text).toContain(LINK);
    expect(text).toContain("ตลาดนัด");
    expect(el.querySelectorAll("a")).toHaveLength(0);
    expect(el.querySelector("table")).not.toBeNull();
    expect(el.querySelectorAll("th")).toHaveLength(2);
    expect(el.querySelector("[data-testid=view-failed]")).toBeNull();
  });

  it("refuses another format or catalog, a foreign component and junk", async () => {
    expect(processView({ ...view, format: "html" }).ok).toBe(false);
    expect(processView({ ...view, catalogId: "other" }).ok).toBe(false);
    expect(processView({ ...view, messages: [] }).ok).toBe(false);
    expect(
      processView({ ...view, messages: "x" as unknown as unknown[] }).ok,
    ).toBe(false);
    const withButton = structuredClone(messages) as typeof messages;
    withButton[1]?.updateComponents?.components.push({
      id: "b",
      component: "Button",
      children: [],
    });
    const el = await draw({ ...view, messages: withButton });
    expect(el.querySelector("[data-testid=view-failed]")?.textContent).toBe(
      "This view could not be drawn.",
    );
    expect(el.textContent).toContain("Plans");
  });
});
