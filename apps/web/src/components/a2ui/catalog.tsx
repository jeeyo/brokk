// brokk's view catalog for @a2ui/react: the three components of
// "brokk:view:1", each a createComponentImplementation of the zod API from
// @brokk/views/components, drawn by brokk's own React components. No other
// component, no function, no Markdown renderer and no action handler.

import { createComponentImplementation } from "@a2ui/react/v0_9";
import { Fragment } from "react";
import { Catalog } from "@a2ui/web_core/v0_9";
import { ListApi, TableApi, TextApi } from "@brokk/views/components";
import { VIEW_CATALOG_ID, VIEW_PROTOCOL_VERSION } from "@brokk/views";
import { ViewList } from "./List";
import { ViewTable } from "./Table";
import { ViewText } from "./Text";

const Text = createComponentImplementation(TextApi, ({ props }) => (
  <ViewText text={String(props.text ?? "")} variant={props.variant} />
));

const List = createComponentImplementation(ListApi, ({ props, buildChild }) => (
  <ViewList>
    {(props.children ?? []).map((child) => {
      const id = typeof child === "string" ? child : String(child);
      return <Fragment key={id}>{buildChild(id)}</Fragment>;
    })}
  </ViewList>
));

const Table = createComponentImplementation(TableApi, ({ props }) => (
  <ViewTable columns={props.columns ?? []} rows={props.rows ?? []} />
));

export const brokkCatalog = new Catalog(
  VIEW_CATALOG_ID,
  VIEW_PROTOCOL_VERSION,
  [Text, List, Table],
);
