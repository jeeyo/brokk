// The shape of a brokk tool and the run it is called for.

import type { RunsContext } from "../runs/context.js";
import type { TokenMode } from "../runs/origin.js";
import type { Q } from "../runs/sql.js";

/** Codes returned as a tool error's text (addendum, "Tool errors"). No error carries free text. */
export type ToolErrorCode =
  | "origin_refused"
  | "not_granted"
  | "token_mismatch"
  | "bad_input"
  | "not_found"
  | "message_limit"
  | "tool_limit"
  | "direct_only"
  | "unknown_source"
  | "no_source"
  | "integration_unavailable"
  | "internal"
  // Phase 4 (memory)
  | "page_limit"
  | "page_changed" // another run or the owner changed it since this run read it
  | "not_writer"
  | "title_taken"
  // Phase 5 (calendar proposals)
  | "attendees_refused"
  | "not_brokk_item"
  | "no_change"
  | "unknown_collection"
  | "date_out_of_range"
  // Phase 9 (a bot's own setup)
  | "name_taken"
  | "unknown_chat"
  // Mentioning on LINE: two people in the chat have the name
  | "ambiguous_name"
  // Phase 6 (views and images)
  | "view_invalid"
  | "not_image"
  | "image_too_large"
  | "image_limit"
  // Phase 7 (sandboxes)
  | "sandbox_not_ready"
  | "sandbox_error"
  | "navigation_failed"
  | "bad_url"
  | "timeout"
  | "search_unavailable" // the search service or engine did not serve it
  | "search_limit" // the search service's rate or credits are used up
  | "watches_off" // Phase 13: no decision model is set up
  // Skills: granting one needs the bot's shell first.
  | "needs_shell";

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly field: string | undefined;
  constructor(code: ToolErrorCode, field?: string) {
    super(code);
    this.name = "ToolError";
    this.code = code;
    this.field = field;
  }

  /**
   * The error's whole text: the code, and for `bad_input` the field name
   * and for `view_invalid` the reason (`view_invalid:<reason>`).
   */
  get text(): string {
    return (this.code === "bad_input" || this.code === "view_invalid") &&
      this.field
      ? `${this.code}:${this.field}`
      : this.code;
  }

  /** `error` for a failure on brokk's side, `refused` for every check. */
  get outcome(): "refused" | "error" {
    return this.code === "internal" ||
      this.code === "integration_unavailable" ||
      this.code === "sandbox_error" ||
      this.code === "navigation_failed" ||
      this.code === "timeout" ||
      this.code === "search_unavailable" ||
      this.code === "search_limit"
      ? "error"
      : "refused";
  }
}

/** The run a token belongs to, as the tool server found it. */
export interface ToolRun {
  runId: string;
  botId: string;
  mode: TokenMode;
  sessionId: string | null;
  conversationId: string | null;
  handoffRequestId: string | null;
}

export interface ToolCall {
  run: ToolRun;
  ctx: RunsContext;
  q: Q;
}

/** An image a tool gives the model (Phase 6, `view_image`). */
export interface ToolImage {
  mimeType: string;
  bytes: Uint8Array;
}

/** What a tool returns: items quoted as data, and an optional plain line after them written by brokk. */
export interface ToolOutput {
  items: unknown[];
  note?: string;
  /**
   * Phase 6: images sent after the text part as MCP image content. Never
   * stored in the run record and not counted in the result limit.
   */
  images?: ToolImage[];
  /**
   * Phase 6: work to do once the tool's transaction has committed (the
   * alert push). Its failure does not fail the tool.
   */
  afterCommit?: () => Promise<void>;
}

export interface JsonSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties: false;
}

export interface ToolDef {
  /** brokk's name, for example `feed_post`. */
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** For read tools: the integration whose `read` grant is checked. */
  readIntegration?: string;
  /** For action tools: the integration whose `action` grant is checked. */
  actionIntegration?: string;
  /** A further check that this run's bot may see the tool. */
  offeredTo?(run: ToolRun, ctx: RunsContext): Promise<boolean>;
  /** Phase 7: the tool grant the bot must hold (`browser`, `shell`); offered only with `sandbox` on. */
  toolGrant?: "browser" | "shell";
  /**
   * Phase 7: run outside a database transaction (a sandbox call can take a
   * minute); `q` is then the pool. Every tool that calls an integration
   * runs outside a transaction: a held transaction must not wait on the
   * pool — with parallel tool calls it would hold every connection while
   * waiting for one of them. A tool that runs in a transaction uses only
   * its own `q`, never the pool.
   */
  outsideTransaction?: boolean;
  run(args: Record<string, unknown>, call: ToolCall): Promise<ToolOutput>;
}
