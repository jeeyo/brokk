// The tool server (addendum, "The tool server"): MCP over Streamable HTTP on
// its own port, path /mcp. Every request must carry `X-Run-Token`; its
// SHA-256 must match a `running` run (or a checkpoint session's token).
// Otherwise the answer is HTTP 401 with no MCP body.
//
// The tool list holds only what the run's origin may call and, for read
// tools, only integrations the bot holds `read` on. Each call then checks,
// in order: the session id (when OpenCode sends one), the tool call limit,
// the origin, the grant; then the tool runs. Every call is recorded in
// `run_tool_calls` as it ends. Results are quoted as data.
//
// Stateless: a fresh MCP server and transport per HTTP request (as C6's rig).

import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as http from "node:http";
import { toNodeListener } from "@brokk/integration-api";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  errorType,
  getLogger,
  getTracer,
  SpanKind,
  SpanStatusCode,
  context,
  trace,
} from "@brokk/telemetry";
import { now } from "../clock.js";
import { toolCallParent } from "../observe/run-trace.js";
import { checkGrant, GrantError } from "../integrations/grants.js";
import type { RunsContext } from "../runs/context.js";
import { originAllows, type TokenMode } from "../runs/origin.js";
import { quoteLimited } from "../runs/quote.js";
import { iso, json, type Q } from "../runs/sql.js";
import { toolGrantsOf } from "../sandbox/state.js";
import { allTools } from "../tools/index.js";
import {
  ToolError,
  type ToolDef,
  type ToolImage,
  type ToolRun,
} from "../tools/types.js";

const log = getLogger("tools");

/** How close to its deadline a run is told to wrap up (at most; a quarter of a shorter run). */
export const WRAP_UP_BEFORE_MS = 180_000;
export const WRAP_UP_NOTE =
  "[This run is almost out of time. Stop investigating and call no more tools: answer now with what you have found, and say what is unfinished.]";

export const TOKEN_HEADER = "x-run-token";
export const SESSION_META = "ai.opencode/sessionID";

/** A fresh run token: 32 random bytes as hex. */
export function newToken(): string {
  return randomBytes(32).toString("hex");
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

interface RunTokenRow {
  id: string;
  bot_id: string;
  origin: TokenMode;
  status: string;
  session_id: string | null;
  conversation_id: string | null;
  handoff_request_id: string | null;
  trace_id: string | null;
}

export interface ToolServer {
  /** fetch-style; tests need no socket. */
  handle(request: Request): Promise<Response>;
  listener(req: IncomingMessage, res: ServerResponse): void;
  listen(port: number, host?: string): Promise<http.Server>;
  /** A checkpoint session's token: no tools, every call refused. Returns the token. */
  addCheckpointToken(runId: string, botId: string): string;
  removeCheckpointToken(token: string): void;
  /** Records a session id for a checkpoint token, for the `_meta` check. */
  setCheckpointSession(token: string, sessionId: string): void;
}

export function createToolServer(ctx: RunsContext): ToolServer {
  const checkpointTokens = new Map<string, ToolRun>();

  async function findRun(
    token: string | null,
  ): Promise<(ToolRun & { traceId: string | null }) | undefined> {
    if (!token || token.length > 256) return undefined;
    const hash = hashToken(token);
    const cp = checkpointTokens.get(hash.toString("hex"));
    if (cp) return { ...cp, traceId: null };
    const rows = await ctx.sql<RunTokenRow[]>`
      select id, bot_id, origin, status, session_id, conversation_id, handoff_request_id, trace_id
      from runs where token_hash = ${hash}`;
    const r = rows[0];
    if (!r || r.status !== "running") return undefined;
    return {
      runId: r.id,
      botId: r.bot_id,
      mode: r.origin,
      sessionId: r.session_id,
      conversationId: r.conversation_id,
      handoffRequestId: r.handoff_request_id,
      traceId: r.trace_id,
    };
  }

  /** Phase 7: whether the bot may call a tool that needs a tool grant (and `sandbox` is on). */
  async function holdsToolGrant(
    run: ToolRun,
    tool: ToolDef,
    grants: { list?: string[] },
  ): Promise<boolean> {
    if (!tool.toolGrant) return true;
    if (!ctx.sandbox) return false;
    // Pod sandboxes are browser-only: web_search and web_fetch through the
    // Lightpanda sidecar when its image is set, and never shell_run.
    if (ctx.sandbox.config.backend === "pod") {
      if (tool.toolGrant === "shell") return false;
      if (tool.toolGrant === "browser" && !ctx.sandbox.config.browserImage)
        return false;
    }
    grants.list ??= (await toolGrantsOf(ctx.sql, run.botId)) ?? [];
    return grants.list.includes(tool.toolGrant);
  }

  /** Tools this run may see: its origin's, read tools only for granted integrations, sandbox tools only with their tool grant. */
  async function offered(run: ToolRun): Promise<ToolDef[]> {
    const out: ToolDef[] = [];
    const grants: { list?: string[] } = {};
    for (const tool of allTools(ctx)) {
      if (!originAllows(run.mode, tool.name)) continue;
      if (!(await holdsToolGrant(run, tool, grants))) continue;
      if (tool.readIntegration) {
        const held = await ctx.grants.capabilities(
          run.botId,
          tool.readIntegration,
        );
        if (!held?.includes("read")) continue;
      }
      if (tool.actionIntegration) {
        const held = await ctx.grants.capabilities(
          run.botId,
          tool.actionIntegration,
        );
        if (!held?.includes("action")) continue;
      }
      if (tool.offeredTo && !(await tool.offeredTo(run, ctx))) continue;
      out.push(tool);
    }
    return out;
  }

  async function record(
    q: Q,
    runId: string,
    tool: string,
    started: Date,
    durationMs: number,
    outcome: "ok" | "refused" | "error",
    errorCode: string | null,
    args: unknown,
    result: unknown,
  ): Promise<void> {
    await q`
      insert into run_tool_calls (run_id, tool, started_at, duration_ms, outcome, error_code, arguments, result)
      values (${runId}, ${tool}, ${iso(started)}::timestamptz, ${durationMs}, ${outcome}, ${errorCode},
        ${json(args)}::jsonb, ${result === null ? null : json(result)}::jsonb)`;
  }

  async function call(
    run: ToolRun,
    name: string,
    args: Record<string, unknown>,
    meta: Record<string, unknown>,
  ): Promise<{
    isError: boolean;
    text: string;
    images: ToolImage[];
    outcome: "ok" | "refused" | "error";
    errorCode: string | null;
    /** The tool's own name, or "unknown": never the model's free text. */
    toolName: string;
  }> {
    const started = now();
    const t0 = performance.now();
    const tool = allTools(ctx).find((t) => t.name === name);
    const toolName = tool ? tool.name : "unknown";
    let outcome: "ok" | "refused" | "error" = "ok";
    let errorCode: string | null = null;
    let text: string;
    let result: unknown = null;
    let images: ToolImage[] = [];
    let afterCommit: (() => Promise<void>) | undefined;
    let deadlineAt: Date | undefined;
    try {
      const sessionId = meta[SESSION_META];
      if (
        typeof sessionId === "string" &&
        run.sessionId !== null &&
        sessionId !== run.sessionId
      ) {
        throw new ToolError("token_mismatch");
      }
      if (run.mode !== "checkpoint") {
        const counted = await ctx.sql<
          { tool_calls: number; deadline_at: string | Date | null }[]
        >`
          update runs set tool_calls = tool_calls + 1 where id = ${run.runId}
          returning tool_calls, deadline_at`;
        const d = counted[0]?.deadline_at;
        if (d) deadlineAt = new Date(d);
        if ((counted[0]?.tool_calls ?? 0) > ctx.config.toolCallLimit)
          throw new ToolError("tool_limit");
      }
      if (!originAllows(run.mode, name)) throw new ToolError("origin_refused");
      if (!tool) throw new ToolError("not_found");
      if (tool.readIntegration) {
        try {
          await checkGrant(ctx.grants, run.botId, tool.readIntegration, "read");
        } catch (err) {
          if (err instanceof GrantError) throw new ToolError("not_granted");
          throw err;
        }
      }
      if (tool.actionIntegration) {
        try {
          await checkGrant(
            ctx.grants,
            run.botId,
            tool.actionIntegration,
            "action",
          );
        } catch (err) {
          if (err instanceof GrantError) throw new ToolError("not_granted");
          throw err;
        }
      }
      if (!(await holdsToolGrant(run, tool, {})))
        throw new ToolError("not_granted");
      const out = tool.outsideTransaction
        ? await tool.run(args, { run, ctx, q: ctx.sql })
        : await ctx.sql.begin((tx) => tool.run(args, { run, ctx, q: tx }));
      // The record keeps the quoted items and the note: never an image.
      result =
        out.note === undefined
          ? { items: out.items }
          : { items: out.items, note: out.note };
      images = out.images ?? [];
      afterCommit = out.afterCommit;
      text =
        quoteLimited(name, out.items, ctx.config.toolResultMaxChars) +
        (out.note ? `\n${out.note}` : "");
    } catch (err) {
      const e = err instanceof ToolError ? err : new ToolError("internal");
      outcome = e.outcome;
      errorCode = e.code;
      text = e.text;
      if (outcome === "refused") {
        ctx.instruments.toolRefused(toolName, e.code);
        log.info("tool.refused", {
          "run.id": run.runId,
          "tool.name": toolName,
          reason: e.code,
          "error.type": e.code,
        });
      }
    }
    const durationMs = Math.round(performance.now() - t0);
    // Near the run's deadline (not past it: then it is being stopped), every
    // answer tells the model to stop and reply: a run that ends at its
    // deadline gives the owner nothing.
    const left = deadlineAt ? deadlineAt.getTime() - now().getTime() : NaN;
    const window = Math.min(
      WRAP_UP_BEFORE_MS,
      (ctx.config.deadlineSeconds * 1000) / 4,
    );
    if (left > 0 && left < window) text += `\n${WRAP_UP_NOTE}`;
    ctx.instruments.toolCall(toolName, outcome, durationMs);
    try {
      await record(
        ctx.sql,
        run.runId,
        name,
        started,
        durationMs,
        outcome,
        errorCode,
        args,
        result,
      );
    } catch {
      // The run may be gone (deleted bot); the call's answer stands.
    }
    ctx.bus.emit(run.runId, { type: "tool", tool: name, outcome });
    if (afterCommit) {
      // After the commit, outside the tool's transaction; never awaited by
      // the model's call, and its failure does not fail the tool.
      void afterCommit().catch((err: unknown) => {
        log.warn("tool.after_commit_failed", {
          "run.id": run.runId,
          "tool.name": toolName,
          "error.type": errorType(err),
        });
      });
    }
    return {
      isError: outcome !== "ok",
      text,
      images,
      outcome,
      errorCode,
      toolName,
    };
  }

  function mcpServer(run: ToolRun & { traceId: string | null }): Server {
    const server = new Server(
      { name: "brokk", version: "3.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: (await offered(run)).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const name = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const meta = (request.params._meta ?? {}) as Record<string, unknown>;
      // observe/run-trace.ts: the running session's context, so the call
      // is a child of run.session. Named after the tool only when it exists.
      const parent = toolCallParent(ctx.bus, run.runId);
      const known = allTools(ctx).some((t) => t.name === name)
        ? name
        : "unknown";
      const span = getTracer("tools").startSpan(
        `tool.call ${known}`,
        {
          kind: SpanKind.SERVER,
          attributes: { "run.id": run.runId, "tool.name": known },
        },
        parent,
      );
      try {
        const out = await context.with(trace.setSpan(parent, span), () =>
          call(run, name, args, meta),
        );
        span.setAttribute("outcome", out.outcome);
        if (out.errorCode) span.setAttribute("error.type", out.errorCode);
        if (out.outcome === "error")
          span.setStatus({ code: SpanStatusCode.ERROR });
        // Phase 6: an image goes after the text part, as MCP image content
        // (C6 q09); OpenCode passes it to the model in a user message.
        return {
          isError: out.isError,
          content: [
            { type: "text" as const, text: out.text },
            ...out.images.map((image) => ({
              type: "image" as const,
              data: Buffer.from(image.bytes).toString("base64"),
              mimeType: image.mimeType,
            })),
          ],
        };
      } catch {
        span.setStatus({ code: SpanStatusCode.ERROR });
        return { isError: true, content: [{ type: "text", text: "internal" }] };
      } finally {
        span.end();
      }
    });
    return server;
  }

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return new Response(null, { status: 404 });
    let run: Awaited<ReturnType<typeof findRun>>;
    try {
      run = await findRun(request.headers.get(TOKEN_HEADER));
    } catch {
      return new Response(null, { status: 503 });
    }
    if (!run) return new Response(null, { status: 401 });
    const server = mcpServer(run);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      void transport.close();
      void server.close();
    }
  }

  const listener = toNodeListener(handle);

  return {
    handle,
    listener,
    listen(port, host = "0.0.0.0") {
      return new Promise((resolve, reject) => {
        const s = http.createServer(listener);
        s.once("error", reject);
        s.listen(port, host, () => resolve(s));
      });
    },
    addCheckpointToken(runId, botId) {
      const token = newToken();
      checkpointTokens.set(hashToken(token).toString("hex"), {
        runId,
        botId,
        mode: "checkpoint",
        sessionId: null,
        conversationId: null,
        handoffRequestId: null,
      });
      return token;
    },
    removeCheckpointToken(token) {
      checkpointTokens.delete(hashToken(token).toString("hex"));
    },
    setCheckpointSession(token, sessionId) {
      const key = hashToken(token).toString("hex");
      const cur = checkpointTokens.get(key);
      if (cur) checkpointTokens.set(key, { ...cur, sessionId });
    },
  };
}
