// @brokk/views: the restricted view catalog, once for both sides. The zod
// component APIs are at "@brokk/views/components" (they need
// @a2ui/web_core); this entry point needs nothing but plain JSON.

import catalogDocument from "./catalog.json" with { type: "json" };

export * from "./limits.js";
export * from "./check.js";

/** The catalog in the JSON shape of A2UI's v0.9 basic catalog, for @a2ui/agent. */
export const VIEW_CATALOG_DOCUMENT: Record<string, unknown> = catalogDocument;

/** What a stored view holds, as `GET /api/views/{id}` answers it. */
export interface StoredView {
  id: string;
  botId: string;
  runId: string | null;
  conversationId: string | null;
  title: string;
  format: string;
  catalogId: string;
  messages: unknown[];
  createdAt: string;
}

/** A view without its messages, for lists. */
export interface ViewSummary {
  id: string;
  botId: string;
  runId: string | null;
  conversationId: string | null;
  title: string;
  components: number;
  createdAt: string;
}
