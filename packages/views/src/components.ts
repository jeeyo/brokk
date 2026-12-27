// The component APIs (zod schemas) of brokk's view catalog, for
// @a2ui/web_core's Catalog and @a2ui/react's createComponentImplementation.
// They accept exactly what src/catalog.json accepts (test/catalog.test.ts).
// Every property is a literal: no binding, function or action forms.

import { CommonSchemas } from "@a2ui/web_core/v0_9";
import { z } from "zod";
import { TEXT_VARIANTS, VIEW_LIMITS } from "./limits.js";

export const TextApi = {
  name: "Text",
  schema: z
    .object({
      text: z.string().max(VIEW_LIMITS.textMax),
      variant: z.enum(TEXT_VARIANTS).optional(),
    })
    .strict(),
};

export const ListApi = {
  name: "List",
  schema: z
    .object({
      children: z
        .array(CommonSchemas.ComponentId)
        .max(VIEW_LIMITS.listChildrenMax),
    })
    .strict(),
};

export const TableApi = {
  name: "Table",
  schema: z
    .object({
      columns: z
        .array(z.string().max(VIEW_LIMITS.cellMax))
        .min(VIEW_LIMITS.tableColumnsMin)
        .max(VIEW_LIMITS.tableColumnsMax),
      rows: z
        .array(z.array(z.string().max(VIEW_LIMITS.cellMax)))
        .max(VIEW_LIMITS.tableRowsMax),
    })
    .strict(),
};

export const VIEW_COMPONENT_APIS = [TextApi, ListApi, TableApi] as const;

export type TextProps = z.infer<typeof TextApi.schema>;
export type ListProps = z.infer<typeof ListApi.schema>;
export type TableProps = z.infer<typeof TableApi.schema>;
