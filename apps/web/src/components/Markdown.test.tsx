// The Markdown renderer as HTML: GitHub-flavoured Markdown drawn, and the
// rules for untrusted text kept (no HTML, no link, no image).

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown";

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

describe("Markdown", () => {
  it("draws headings under the page's own, lists, bold and code", () => {
    const h = html("# Family\n- **Mai**: dinner Sat\n- Bank\n\nPlain `x` line");
    expect(h).toContain("<h3");
    expect(h).toContain("<strong>Mai</strong>");
    expect(h).toMatch(/<ul[^>]*>\s*<li[^>]*>/);
    expect(h).toMatch(/<code[^>]*>x<\/code>/);
  });

  it("draws a table with its alignment, in a box that scrolls on its own", () => {
    const h = html(
      [
        "| Day | Distance | Pace |",
        "| :-- | ---: | :-: |",
        "| Mon | **6.6 km** | 17:07 |",
        "| Tue | `a\\|b` | x \\| y |",
      ].join("\n"),
    );
    expect(h).toContain('data-testid="md-table"');
    expect(h).toContain("overflow-x-auto");
    expect(h.match(/<th /g)).toHaveLength(3);
    expect(h.match(/<tr /g)).toHaveLength(3);
    expect(h).toContain("text-align:right");
    expect(h).toContain("text-align:center");
    expect(h).toContain("<strong>6.6 km</strong>");
    expect(h).toContain("x | y");
  });

  it("draws nested and numbered lists, strikethrough, tasks, quotes and rules", () => {
    const h = html(
      "3. three\n4. four\n   - nested\n\n~~old~~\n\n- [x] done\n- [ ] todo\n\n> quoted\n\n---",
    );
    expect(h).toContain(
      '<ol class="m-0 grid list-decimal gap-1 pl-5" start="3">',
    );
    expect(h).toMatch(/<li[^>]*>four\s*<ul/);
    expect(h).toContain("<del");
    expect(h).toContain('type="checkbox"');
    expect(h).toContain("disabled");
    expect(h).toContain("<blockquote");
    expect(h).toContain("<hr");
  });

  it("makes no link, loads no image, and draws no HTML", () => {
    const h = html(
      "[the menu](https://evil.example/x) https://plain.example ![tracker](https://evil.example/t.png) <b>bold</b> <script>alert(1)</script> <img src=x onerror=alert(1)>",
    );
    expect(h).not.toContain("<a ");
    expect(h).not.toContain("<img");
    expect(h).not.toContain("<script");
    expect(h).not.toContain("onerror");
    expect(h).not.toContain("<b>");
    expect(h).toContain("the menu");
    expect(h).toContain("(https://evil.example/x)");
    expect(h).toContain("https://plain.example");
    expect(h).not.toContain("(https://plain.example)");
    expect(h).toContain("[image: tracker]");
  });

  it("shows no address for a javascript: link", () => {
    const h = html("[click](javascript:alert(1))");
    expect(h).toContain("click");
    expect(h).not.toContain("javascript");
  });
});
