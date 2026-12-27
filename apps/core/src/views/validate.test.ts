// The render tool's check (Phase 6 addendum, "The render tool"): what is
// accepted, and the reason for each refusal. No database.

import { describe, expect, it } from "vitest";
import { checkExpress, wrapExpress } from "./validate.js";
import { viewPromptSnippet } from "./catalog.js";

const EXAMPLE = [
  "root = List([heading, plans])",
  'heading = Text("แผนสัปดาห์นี้", variant="heading")',
  'plans = Table(columns=["วัน", "แผน"], rows=[["เสาร์ 21 พ.ย.", "กินข้าวกับแม่"], ["อาทิตย์ 22 พ.ย.", "ตลาดนัด"]])',
].join("\n");

const reason = (express: string) => {
  const r = checkExpress(express);
  return r.ok ? "ok" : r.reason;
};

const cols = (n: number) =>
  `[${Array.from({ length: n }, (_, i) => `"c${i}"`).join(", ")}]`;

describe("checkExpress", () => {
  it("accepts the addendum's example", () => {
    const r = checkExpress(EXAMPLE);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.components).toBe(3);
  });

  it("accepts text already wrapped in <a2ui>", () => {
    expect(wrapExpress("<a2ui>x</a2ui>")).toBe("<a2ui>x</a2ui>");
    expect(reason(`<a2ui>\nroot = Text("a")\n</a2ui>`)).toBe("ok");
  });

  it.each([
    ["an image", 'root = Image("https://example.test/a.png")'],
    ["a text field", 'root = TextField("Name")'],
    ["a button", 'root = Button(t, Event("x"))\nt = Text("hi")'],
  ])("refuses %s with component_not_allowed", (_n, express) => {
    expect(reason(express)).toBe("component_not_allowed");
  });

  it("refuses malformed Express with syntax", () => {
    expect(reason("root = List([a,")).toBe("syntax");
    expect(reason('root = Text("a" ?required)')).toBe("syntax");
  });

  it("refuses a binding, an Event and a check rule", () => {
    expect(reason("root = Text($/name)")).toBe("property_not_allowed");
    expect(reason('root = Table(["a"], $/rows)')).toBe("property_not_allowed");
    expect(reason('root = Text("a", variant=Event("x"))')).toBe(
      "function_not_allowed",
    );
    expect(reason('root = Text(formatString("x"))')).toBe(
      "function_not_allowed",
    );
    expect(reason('root = Text("a", variant=required($/x))')).not.toBe("ok");
    expect(reason('root = Text("a", accessibility={label: $/x})')).toBe(
      "property_not_allowed",
    );
    expect(reason('$/x = "a"\nroot = Text("a")')).toBe("property_not_allowed");
  });

  it("refuses a missing property", () => {
    expect(reason('root = Table(columns=["a"])')).toBe("missing_property");
    // No root: the library finds no surface to fill.
    expect(reason('x = Text("a")')).not.toBe("ok");
    expect(reason("root = List([a])")).toBe("missing_property");
  });

  it("refuses limits with too_large", () => {
    expect(reason(`root = Table(${cols(13)}, [])`)).toBe("too_large");
    expect(reason(`root = Table(${cols(12)}, [])`)).toBe("ok");
    expect(reason(`root = Text("${"x".repeat(4001)}")`)).toBe("too_large");
    expect(reason('root = Table(["a","b"], [["x"]])')).toBe("too_large");
    // 301 components: a list of 150 lists of one text each, plus the root.
    const lists = Array.from({ length: 150 }, (_, i) => `l${i}`);
    const lines = [
      `root = List([${lists.slice(0, 100).join(", ")}, more])`,
      `more = List([${lists.slice(100).join(", ")}])`,
      ...lists.map((l, i) => `${l} = List([t${i}])\nt${i} = Text("x")`),
    ];
    expect(reason(lines.join("\n"))).toBe("too_large");
  });

  it("refuses text outside the block and a second surface", () => {
    expect(reason('<a2ui>root = Text("a")</a2ui> and more')).toBe(
      "text_outside",
    );
    expect(
      reason('surface("a")\nroot = Text("a")\nsurface("b")\nroot = Text("b")'),
    ).toBe("not_one_surface");
    expect(reason('deleteSurface("main")')).toBe("not_one_surface");
  });

  it("draws a link as plain text: the text is kept as written", () => {
    const r = checkExpress('root = Text("[site](https://example.test)")');
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(JSON.stringify(r.messages)).toContain(
        "[site](https://example.test)",
      );
  });
});

describe("viewPromptSnippet", () => {
  it("names the three components and is at most 6 000 characters", () => {
    const s = viewPromptSnippet();
    expect(s.length).toBeLessThanOrEqual(6000);
    for (const c of ["Text(", "List(", "Table("]) expect(s).toContain(c);
    expect(s).not.toContain("• Image(");
  });
});
