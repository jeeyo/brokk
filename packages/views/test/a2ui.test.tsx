// @vitest-environment happy-dom
//
// The first test of the Phase 6 addendum ("If A2UI does not work as read"):
// compile the example with @a2ui/agent 0.1.0 against catalog.json, feed the
// messages to @a2ui/web_core's MessageProcessor with the brokk catalog, and
// draw them with @a2ui/react in a DOM.

import {
  A2uiGenerator,
  CatalogConfig,
  InMemoryCatalogProvider,
  validatePayload,
} from "@a2ui/agent";
import {
  A2uiSurface,
  createComponentImplementation,
  type ReactCatalogComponent,
} from "@a2ui/react/v0_9";
import { Catalog, MessageProcessor } from "@a2ui/web_core/v0_9";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { ListApi, TableApi, TextApi } from "../src/components.js";
import {
  VIEW_CATALOG_DOCUMENT,
  VIEW_CATALOG_ID,
  checkViewMessages,
} from "../src/index.js";
import { EXAMPLE_EXPRESS } from "./example.js";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const Text = createComponentImplementation(TextApi, ({ props }) => {
  if (props.variant === "heading") return <h3>{props.text}</h3>;
  if (props.variant === "caption") return <small>{props.text}</small>;
  return <p>{props.text}</p>;
});
const List = createComponentImplementation(ListApi, ({ props, buildChild }) => (
  <div data-a2ui="list">{props.children.map((id) => buildChild(id))}</div>
));
const Table = createComponentImplementation(TableApi, ({ props }) => (
  <table>
    <thead>
      <tr>
        {props.columns.map((column, i) => (
          <th key={i}>{column}</th>
        ))}
      </tr>
    </thead>
    <tbody>
      {props.rows.map((row, r) => (
        <tr key={r}>
          {row.map((cell, c) => (
            <td key={c}>{cell}</td>
          ))}
        </tr>
      ))}
    </tbody>
  </table>
));

function compile(express: string): unknown[] {
  const catalog = new InMemoryCatalogProvider(
    VIEW_CATALOG_DOCUMENT,
    "v0.9",
  ).load();
  const processor = new A2uiGenerator([
    new CatalogConfig(catalog),
  ]).createProcessor({
    "v0.9": { supportedCatalogIds: [VIEW_CATALOG_ID] },
  });
  const parts = processor.parseResponse(`<a2ui>\n${express}\n</a2ui>`);
  const blocks = parts.filter((part) => part.type === "a2ui");
  expect(blocks).toHaveLength(1);
  const messages = (blocks[0] as { a2ui: unknown[] }).a2ui;
  validatePayload([catalog], messages);
  return messages;
}

async function draw(messages: unknown[]): Promise<HTMLElement> {
  const processor = new MessageProcessor<ReactCatalogComponent>([
    new Catalog(VIEW_CATALOG_ID, "v0.9", [Text, List, Table]),
  ]);
  processor.processMessages(messages as never);
  const surfaces = Array.from(processor.model.surfacesMap.values());
  const surface = surfaces[0];
  if (surfaces.length !== 1 || !surface)
    throw new Error("expected one surface");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<A2uiSurface surface={surface} />);
  });
  return host;
}

describe("A2UI as read", () => {
  it("compiles the example, processes it and draws it", async () => {
    const messages = compile(EXAMPLE_EXPRESS);
    expect(checkViewMessages(messages)).toEqual({
      ok: true,
      components: 3,
      surfaceId: "main",
    });
    const host = await draw(messages);
    expect(host.querySelector("h3")?.textContent).toBe("แผนสัปดาห์นี้");
    const cells = Array.from(host.querySelectorAll("td")).map(
      (cell) => cell.textContent,
    );
    expect(cells).toEqual([
      "เสาร์ 21 พ.ย.",
      "กินข้าวกับแม่",
      "อาทิตย์ 22 พ.ย.",
      "ตลาดนัด",
    ]);
    expect(
      Array.from(host.querySelectorAll("th")).map((th) => th.textContent),
    ).toEqual(["วัน", "แผน"]);
  });

  it("draws a link as plain text, with no link element", async () => {
    const messages = compile(
      'root = List([a, b])\na = Text("[site](https://example.test)")\nb = Text("see https://example.test/x")',
    );
    const host = await draw(messages);
    expect(host.querySelector("a")).toBeNull();
    expect(host.textContent).toContain("[site](https://example.test)");
    expect(host.textContent).toContain("see https://example.test/x");
  });
});
