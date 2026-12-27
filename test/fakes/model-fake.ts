// A scripted OpenAI-compatible model server, so runs can be tested without
// the graphics card. Written in Phase 1, extended in Phase 3 for OpenCode
// 2.3.0 (brokk-phase-3-addendum.md, "Test fakes").
//
// It answers POST /v1/chat/completions (plain and `stream: true`) with the
// next reply from a script, in order. A reply is text, tool calls, or both:
//
//   {
//     "model": "fake-model",
//     "replies": [
//       { "tool_calls": [{ "name": "brokk_feed_post", "arguments": { "text": "hi" } }] },
//       { "content": "Done." }
//     ],
//     "byAgent": { "checkpoint": [{ "content": "Summary ..." }] }
//   }
//
// Choosing the answer, in order:
//   1. A request that offers no tools is OpenCode's title request: answered
//      "brokk run" (TITLE_REPLY) and counted; no script reply is used.
//   2. A request whose last user message is OpenCode's compaction ask (its
//      template headings) is answered 500 `compaction_refused` and recorded,
//      so a test that reaches OpenCode's own shortening fails.
//   3. If the system text carries an agent marker `[brokk-agent:<id>]` and
//      the script has `byAgent[<id>]`, the next reply of that list.
//   4. Otherwise the next of `replies`.
// An exhausted list answers 500 `script_exhausted`, so a test that makes one
// call too many fails loudly.
//
// Every answer reports usage estimated as characters / 3 (C6: OpenCode
// decides on compaction from the usage the model reports). A reply may
// stream its content `repeat` times, `chunkDelayMs` apart (deadline and
// interrupt tests); a client that closes the stream early is recorded.
//
// Other routes (with or without the /v1 prefix):
//   GET  /v1/models   the script's model name
//   GET  /requests    every chat request so far: its record and its body
//   GET  /state       { titleRequests, compactionRequested, requests }
//   POST /script      replace the script (body: a script) and forget requests
//   POST /reset       start the script again and forget the requests
//
// Run directly:  MODEL_FAKE_SCRIPT=path/to/script.json node test/fakes/model-fake.ts
// Settings: MODEL_FAKE_SCRIPT (optional; empty script without it),
// MODEL_FAKE_PORT (default 9091), MODEL_FAKE_HOST (default 0.0.0.0).

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serveHandler } from "./serve.ts";

export interface ScriptedToolCall {
  /** The name as offered, for example "brokk_feed_post" or "read". */
  name: string;
  /** An object (sent JSON-encoded) or a string sent as is. */
  arguments: unknown;
  id?: string;
}

export interface ScriptedReply {
  content?: string;
  tool_calls?: ScriptedToolCall[];
  finish_reason?: "stop" | "tool_calls" | "length";
  /** Stream `content` this many times, one chunk each (default 1). */
  repeat?: number;
  /** Wait this long between streamed chunks. */
  chunkDelayMs?: number;
}

export interface ModelScript {
  model?: string;
  replies: ScriptedReply[];
  /** Replies for requests whose system text names this agent. */
  byAgent?: Record<string, ScriptedReply[]>;
}

export interface ModelFakeOptions {
  script: ModelScript;
  port?: number;
  host?: string;
}

/** The marker each brokk agent's system text ends with. */
export const AGENT_MARKER = /\[brokk-agent:([a-z][a-z-]*)\]/;
export const TITLE_REPLY = "brokk run";
/** OpenCode 2.3.0's compaction template headings (check C6 q08). */
export const COMPACTION_HEADINGS = [
  "## Objective",
  "## Requirements",
  "## Decisions",
  "## Work State",
  "## Next Move",
  "## Relevant Files",
  "## Important Context",
] as const;

export interface RequestRecord {
  index: number;
  /** ISO time received. */
  at: string;
  /** From the agent marker in the system text. */
  agent: string | null;
  /** Tool names offered. */
  tools: string[];
  /** Message roles, in order. */
  roles: string[];
  /** Offered no tools: answered TITLE_REPLY. */
  title: boolean;
  /** OpenCode's compaction ask: answered 500. */
  compaction: boolean;
  /** Answered from the script. */
  scripted: boolean;
  /** The client closed the stream before the end. */
  closedEarly: boolean;
  /**
   * Phase 6: the media type of each `image_url` data part in the request's
   * messages, in order (for example "image/png"). Never the data.
   */
  images: string[];
}

/** The media types of the `image_url` data parts in the messages. */
export function imageTypes(messages: readonly ChatMessage[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    const content = (m as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content as { type?: unknown; image_url?: unknown }[]) {
      if (part?.type !== "image_url") continue;
      const iu = part.image_url;
      const url =
        typeof iu === "string"
          ? iu
          : typeof (iu as { url?: unknown })?.url === "string"
            ? (iu as { url: string }).url
            : "";
      const type = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)[;,]/i.exec(url)?.[1];
      out.push(type ? type.toLowerCase() : "unknown");
    }
  }
  return out;
}

function checkReplies(replies: unknown, where: string): void {
  if (!Array.isArray(replies)) throw new Error(`${where} must be an array`);
  (replies as ScriptedReply[]).forEach((r, i) => {
    if (
      r.content === undefined &&
      (r.tool_calls === undefined || r.tool_calls.length === 0)
    ) {
      throw new Error(`reply ${i} has neither content nor tool_calls`);
    }
  });
}

export function parseScript(text: string): ModelScript {
  return checkScript(JSON.parse(text) as unknown);
}

export function checkScript(parsed: unknown): ModelScript {
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { replies?: unknown }).replies)
  ) {
    throw new Error("model script must be an object with a `replies` array");
  }
  const script = parsed as ModelScript;
  checkReplies(script.replies, "replies");
  for (const [agent, replies] of Object.entries(script.byAgent ?? {})) {
    checkReplies(replies, `byAgent.${agent}`);
  }
  return script;
}

export async function loadScript(path: string): Promise<ModelScript> {
  return parseScript(await readFile(path, "utf8"));
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function toolCallsFor(reply: ScriptedReply) {
  return (reply.tool_calls ?? []).map((c, index) => ({
    index,
    id: c.id ?? `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
    type: "function" as const,
    function: {
      name: c.name,
      arguments:
        typeof c.arguments === "string"
          ? c.arguments
          : JSON.stringify(c.arguments ?? {}),
    },
  }));
}

function finishReason(reply: ScriptedReply): string {
  return (
    reply.finish_reason ?? (reply.tool_calls?.length ? "tool_calls" : "stop")
  );
}

interface ChatMessage {
  role?: string;
  content?: unknown;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { text?: unknown }) =>
        typeof part?.text === "string" ? part.text : "",
      )
      .join("\n");
  }
  return "";
}

function isCompactionAsk(messages: ChatMessage[]): boolean {
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const text = textOf(lastUser?.content);
  return (
    COMPACTION_HEADINGS.every((h) => text.includes(h)) ||
    text.includes("MUST summarize the conversation") ||
    text.includes("did not fill in the required summary template")
  );
}

export interface ModelFakeHandler {
  /** Chat request bodies received, in order. Kept in memory only (tests read them; never logged). */
  requests: unknown[];
  records: RequestRecord[];
  titleRequests(): number;
  compactionRequested(): boolean;
  /** Replace the script and forget the requests. */
  setScript(script: ModelScript): void;
  /** Start the script again and forget the requests. */
  reset(): void;
  /** Answers one request. Usable as a `fetch` replacement. */
  handle(request: Request): Promise<Response>;
  fetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createModelFake(initial: ModelScript): ModelFakeHandler {
  let script = checkScript(initial);
  const requests: unknown[] = [];
  const records: RequestRecord[] = [];
  let next = 0;
  let nextByAgent = new Map<string, number>();

  function usage(body: Record<string, unknown>, replyChars: number) {
    const promptChars =
      JSON.stringify(body["messages"] ?? []).length +
      JSON.stringify(body["tools"] ?? []).length;
    const prompt = Math.max(1, Math.ceil(promptChars / 3));
    const completion = Math.max(1, Math.ceil(replyChars / 3));
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    };
  }

  function pick(record: RequestRecord): ScriptedReply | undefined {
    if (record.title) return { content: TITLE_REPLY };
    const list =
      record.agent !== null ? script.byAgent?.[record.agent] : undefined;
    if (list && record.agent !== null) {
      const i = nextByAgent.get(record.agent) ?? 0;
      nextByAgent.set(record.agent, i + 1);
      record.scripted = i < list.length;
      return list[i];
    }
    const reply = script.replies[next];
    next += 1;
    record.scripted = reply !== undefined;
    return reply;
  }

  function completion(
    body: Record<string, unknown>,
    record: RequestRecord,
  ): Response {
    const model = script.model ?? "fake-model";
    if (record.compaction) {
      return json(500, {
        error: {
          message: "the model fake refuses OpenCode's compaction",
          type: "compaction_refused",
        },
      });
    }
    const reply = pick(record);
    if (!reply) {
      return json(500, {
        error: {
          message: "the model script has no more replies",
          type: "script_exhausted",
        },
      });
    }
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const toolCalls = toolCallsFor(reply);
    const repeat = Math.max(1, reply.repeat ?? 1);
    const replyChars =
      (reply.content ?? "").length * repeat +
      JSON.stringify(toolCalls).length * (toolCalls.length ? 1 : 0);
    const u = usage(body, replyChars);

    if (body["stream"] === true) {
      const encoder = new TextEncoder();
      const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        encoder.encode(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        );
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(chunk({ role: "assistant", content: "" }, null));
          if (reply.content) {
            for (let i = 0; i < repeat && !cancelled; i++) {
              if (i > 0 && reply.chunkDelayMs) await sleep(reply.chunkDelayMs);
              if (cancelled) break;
              controller.enqueue(chunk({ content: reply.content }, null));
            }
          }
          if (cancelled) return;
          for (const call of toolCalls)
            controller.enqueue(chunk({ tool_calls: [call] }, null));
          controller.enqueue(chunk({}, finishReason(reply)));
          // Usage always, not only with stream_options.include_usage.
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [], usage: u })}\n\n`,
            ),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
        cancel() {
          cancelled = true;
          record.closedEarly = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        },
      });
    }

    return json(200, {
      id,
      object: "chat.completion",
      created,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content:
              reply.content === undefined ? null : reply.content.repeat(repeat),
            ...(toolCalls.length
              ? { tool_calls: toolCalls.map(({ index: _i, ...rest }) => rest) }
              : {}),
          },
          finish_reason: finishReason(reply),
        },
      ],
      usage: u,
    });
  }

  function recordFor(body: Record<string, unknown>): RequestRecord {
    const messages = Array.isArray(body["messages"])
      ? (body["messages"] as ChatMessage[])
      : [];
    const tools = Array.isArray(body["tools"])
      ? (body["tools"] as { function?: { name?: unknown } }[])
          .map((t) => t.function?.name)
          .filter((n): n is string => typeof n === "string")
      : [];
    const system = messages
      .filter((m) => m.role === "system" || m.role === "developer")
      .map((m) => textOf(m.content))
      .join("\n");
    const agent = AGENT_MARKER.exec(system)?.[1] ?? null;
    return {
      index: records.length,
      at: new Date().toISOString(),
      agent,
      tools,
      roles: messages.map((m) => String(m.role)),
      title: tools.length === 0,
      compaction: isCompactionAsk(messages),
      scripted: false,
      closedEarly: false,
      images: imageTypes(messages),
    };
  }

  const forget = () => {
    next = 0;
    nextByAgent = new Map();
    requests.length = 0;
    records.length = 0;
  };

  const fake: ModelFakeHandler = {
    requests,
    records,
    titleRequests: () => records.filter((r) => r.title).length,
    compactionRequested: () => records.some((r) => r.compaction),
    setScript(s) {
      script = checkScript(s);
      forget();
    },
    reset: forget,
    async handle(request) {
      const path = new URL(request.url).pathname.replace(/^\/v1/, "");
      switch (`${request.method} ${path}`) {
        case "POST /chat/completions": {
          let body: Record<string, unknown>;
          try {
            body = (await request.json()) as Record<string, unknown>;
          } catch {
            return json(400, {
              error: { message: "bad request", type: "invalid_request" },
            });
          }
          const record = recordFor(body);
          requests.push(body);
          records.push(record);
          return completion(body, record);
        }
        case "GET /models":
          return json(200, {
            object: "list",
            data: [
              {
                id: script.model ?? "fake-model",
                object: "model",
                created: 0,
                owned_by: "fake",
              },
            ],
          });
        case "GET /requests":
          return json(
            200,
            records.map((r, i) => ({ ...r, body: requests[i] })),
          );
        case "GET /state":
          return json(200, {
            titleRequests: fake.titleRequests(),
            compactionRequested: fake.compactionRequested(),
            requests: records.length,
          });
        case "POST /script": {
          try {
            fake.setScript(checkScript(await request.json()));
          } catch (e) {
            return json(400, {
              error: { message: (e as Error).message, type: "bad_script" },
            });
          }
          return json(200, { ok: true });
        }
        case "POST /reset":
          fake.reset();
          return json(200, { ok: true });
        default:
          return json(404, {
            error: { message: "not found", type: "not_found" },
          });
      }
    },
    fetch: (input, init) => fake.handle(new Request(input, init)),
  };
  return fake;
}

export interface ModelFakeServer extends ModelFakeHandler {
  /** Base address for an OpenAI client, ending in /v1. */
  url: string;
  server: Server;
  close(): Promise<void>;
}

export async function startModelFake(
  options: ModelFakeOptions,
): Promise<ModelFakeServer> {
  const fake = createModelFake(options.script);
  let base = "http://localhost";
  const server = serveHandler(
    (request) => fake.handle(request),
    () => base,
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () =>
      resolve(),
    );
  });
  const port = (server.address() as AddressInfo).port;
  base = `http://localhost:${port}`;
  return {
    ...fake,
    url: `${base}/v1`,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

if (import.meta.main) {
  const scriptPath = process.env["MODEL_FAKE_SCRIPT"];
  const port = Number(process.env["MODEL_FAKE_PORT"] ?? 9091);
  const fake = await startModelFake({
    script: scriptPath ? await loadScript(scriptPath) : { replies: [] },
    port,
    host: process.env["MODEL_FAKE_HOST"] ?? "0.0.0.0",
  });
  console.log(`model-fake listening at ${fake.url}`);
  const stop = () => {
    void fake.close().then(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
