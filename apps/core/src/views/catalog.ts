// The allowed A2UI components: Text, List and Table (design, "Output and the
// coverage stamp"). No remote images, no input fields or buttons; a link is
// shown as its text. A thin wrapper around @brokk/views, which holds the
// catalog once for brokk-core and the web UI.

import {
  A2uiGenerator,
  CatalogConfig,
  InMemoryCatalogProvider,
  type A2uiRequestProcessor,
} from "@a2ui/agent";
import { VIEW_CATALOG_DOCUMENT, VIEW_CATALOG_ID } from "@brokk/views";

/** `@a2ui/agent`'s catalog object for brokk's catalog document. */
export type ViewCatalog = ReturnType<InMemoryCatalogProvider["load"]>;

/** The longest catalog prompt snippet put into the tool's description. */
export const PROMPT_SNIPPET_MAX = 6000;

let loaded: { catalog: ViewCatalog; generator: A2uiGenerator } | undefined;

function load(): { catalog: ViewCatalog; generator: A2uiGenerator } {
  if (!loaded) {
    const catalog = new InMemoryCatalogProvider(
      VIEW_CATALOG_DOCUMENT,
      "v0.9",
    ).load();
    loaded = {
      catalog,
      generator: new A2uiGenerator([new CatalogConfig(catalog)]),
    };
  }
  return loaded;
}

/** brokk's catalog, loaded once. */
export function viewCatalog(): ViewCatalog {
  return load().catalog;
}

/**
 * A fresh request processor for one check, with no state: each view is new
 * UI (the library's "chat" case), checked against an empty state.
 */
export function newViewProcessor(): A2uiRequestProcessor {
  return load().generator.createProcessor({
    "v0.9": { supportedCatalogIds: [VIEW_CATALOG_ID] },
  });
}

let snippet: string | undefined;

/** The library's prompt snippet for the catalog, built once, at most 6 000 characters. */
export function viewPromptSnippet(): string {
  snippet ??= newViewProcessor().promptSnippet.slice(0, PROMPT_SNIPPET_MAX);
  return snippet;
}
