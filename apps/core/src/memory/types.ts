// The memory service's types (Phase 4 addendum, "Service"). The route file
// calls only this service; a route test can pass a test double.
//
// Conventions as in services.ts: every time an ISO 8601 string with offset,
// every id a UUID string, refusals as ServiceError(code, field?).

import type { Page, RunOrigin } from "../services.js";

export type MemoryScope = "private" | "shared";

export interface MemoryPageSummary {
  id: string;
  scope: MemoryScope;
  /** Private pages: the bot it belongs to. Null for a shared page. */
  botId: string | null;
  /** Shared pages: the writer bot (id null after it was deleted). Null for a private page. */
  writer: { botId: string | null; name: string | null } | null;
  title: string;
  /** Characters of the page's text. */
  chars: number;
  writtenBy: "run" | "owner";
  runOrigin: RunOrigin | null;
  /** written_by = run and run_read_chat. */
  marked: boolean;
  updatedAt: string;
}

export interface MemorySourceMessage {
  chatName: string | null;
  senderName: string | null;
  sentAt: string;
  text: string | null;
}

export interface MemoryPageView extends MemoryPageSummary {
  text: string;
  links: { id: string; title: string }[];
  version: number;
  source: {
    /** Links to the run page. */
    runId: string | null;
    /** Shared pages: the confirmed request that last wrote it. */
    requestId: string | null;
    eventCount: number;
    /** Read from events while they exist. */
    messages: MemorySourceMessage[];
    /** Source ids whose events no longer exist. */
    messagesGone: number;
  };
  createdAt: string;
}

export interface MemoryFilter extends Page {
  /** Phase 11: only this user's bots (set by the routes from the session). */
  userId?: string | undefined;
  /** Private pages of this bot, plus shared pages. Without it: shared pages only. */
  botId?: string | undefined;
  scope?: MemoryScope | "all" | undefined;
  /** The search (memory/search.ts); results in search order, at most 50. */
  q?: string | undefined;
}

export interface MemoryUpdate {
  title?: string;
  text?: string;
  /** Page ids. */
  links?: string[];
  version: number;
}

export interface MemoryService {
  list(filter: MemoryFilter): Promise<MemoryPageSummary[]>;
  get(id: string): Promise<MemoryPageView>;
  /**
   * The owner's correction. `conflict` when `version` is not the current
   * one; `conflict` with field `title` when the title is taken. The service
   * checks every value itself (`bad_input` naming the field), so a route may
   * pass the parsed body as it came.
   */
  update(id: string, input: MemoryUpdate): Promise<MemoryPageView>;
  remove(id: string): Promise<void>;
}
