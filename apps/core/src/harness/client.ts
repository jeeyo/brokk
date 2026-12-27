// Every call brokk-core makes to brokk-harness: OpenCode's server through
// @opencode/client 2.3.0 (HTTP Basic, user `opencode`, as C6's rig/lib.ts)
// and the workspace endpoint (bearer token). The worker depends only on the
// HarnessClient interface; tests use fake-harness.ts.
//
// No prompt, message or tool text is logged here.

import { randomBytes } from "node:crypto";
import { OpenCode } from "@opencode/client";
import { getTracer, SpanKind, withSpan } from "@brokk/telemetry";
import { quoteText } from "../runs/quote.js";

/** Failure classes the worker maps to run failures. */
export type HarnessErrorCode =
  | "unavailable" // OpenCode or the workspace did not answer, or answered an error
  | "exists" // POST /v1/sessions: the directory exists
  | "refused" // POST /v1/sessions/{id}/check: unexpected entry
  | "too_large"; // POST /v1/sessions: over 8 MiB

export class HarnessError extends Error {
  readonly code: HarnessErrorCode;
  constructor(code: HarnessErrorCode) {
    super(code);
    this.name = "HarnessError";
    this.code = code;
  }
}

/** One earlier turn given to an imported session. */
export type ImportTurn =
  { role: "user"; text: string } | { role: "assistant"; text: string };

export interface ImportInput {
  agent: string;
  directory: string;
  title: string;
  /** The checkpoint's text (already quoted), given as a completed compaction message. */
  summary: string | null;
  turns: ImportTurn[];
}

export interface FollowedText {
  connected: Promise<void>;
  ended: Promise<void>;
}

export type SessionOutcome = "succeeded" | "failed" | "interrupted" | "unknown";

export interface SessionResult {
  outcome: SessionOutcome;
  /** The last assistant text, or null. */
  output: string | null;
  /**
   * The ids the tools called after `output` was written answered with (a
   * card's request, a view): what the text came before.
   */
  madeAfterOutput: string[];
  tokens: { input: number; output: number; reasoning: number } | null;
}

export interface HarnessClient {
  // Workspace endpoint.
  createDirectory(runId: string, conversation?: string): Promise<string>;
  /** Throws HarnessError("refused") when the directory holds anything unexpected. */
  checkDirectory(runId: string): Promise<void>;
  removeDirectory(runId: string): Promise<void>;
  listDirectories(): Promise<string[]>;
  // OpenCode.
  addMcp(directory: string, token: string): Promise<void>;
  removeMcp(directory: string): Promise<void>;
  /** True when `agent.list` for the directory lists the agent. */
  hasAgent(directory: string, agent: string): Promise<boolean>;
  createSession(input: {
    agent: string;
    directory: string;
    title: string;
  }): Promise<string>;
  importSession(input: ImportInput): Promise<string>;
  prompt(sessionId: string, text: string): Promise<void>;
  /**
   * Gives a session that is at work one more user message: the model reads
   * it at its next step. An idle session starts on it at once.
   */
  steer(sessionId: string, text: string): Promise<void>;
  /** Resolves when the session is idle; rejects when `signal` aborts. */
  waitIdle(sessionId: string, signal: AbortSignal): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  /** The reply to the latest prompt so far (no imported history), for streaming. */
  currentText(sessionId: string): Promise<string>;
  /**
   * Follows the reply text OpenCode streams for the session as the model
   * writes it (`session.text.delta`), calling `onText` with each piece until
   * `signal` aborts. The message list (currentText) has no text for a reply
   * until it completes, so this is what makes a reply grow on screen.
   * `connected` resolves once the event stream is open, or as soon as it
   * fails; `ended` when it stops. Neither rejects: currentText is the
   * fallback.
   */
  followText(
    sessionId: string,
    onText: (text: string) => void,
    signal: AbortSignal,
  ): FollowedText;
  /** With `prompt`, `output` is only what was written since it (outputSince). */
  result(sessionId: string, prompt?: string): Promise<SessionResult>;
  removeSession(sessionId: string): Promise<void>;
  sessionExists(sessionId: string): Promise<boolean>;
  listSessions(): Promise<string[]>;
}

export interface HarnessClientOptions {
  baseUrl: string;
  password: string;
  workspaceUrl: string;
  workspaceToken: string;
  toolServerUrl: string;
  fetch?: typeof fetch;
}

const B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let idSeq = 0;
/** A fresh id in OpenCode's shape: prefix, 12 hex characters of time, 14 base-62 (C6 q07). */
export function openCodeId(prefix: "ses" | "msg"): string {
  const t = (BigInt(Date.now()) * 4096n + BigInt(idSeq++ % 4096))
    .toString(16)
    .padStart(12, "0")
    .slice(-12);
  const r = Array.from(randomBytes(14), (b) => B62[b % 62]).join("");
  return `${prefix}_${t}${r}`;
}

type AssistantContent = {
  type: string;
  text?: string;
  /** A tool call's state; a finished one holds the tool's answer. */
  state?: { status?: string; content?: unknown };
};
type MessageInfo = {
  type: string;
  /** A user message's text. */
  text?: string;
  content?: AssistantContent[];
};

export function lastAssistantText(
  messages: readonly MessageInfo[],
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.type !== "assistant" || !Array.isArray(m.content)) continue;
    const text = m.content
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
    if (text.trim() !== "") return text;
  }
  return null;
}

/**
 * What the bot wrote since `prompt`: the last text of the answer to it and
 * of the answer to each message the owner sent meanwhile (steer), so that an
 * answer finished before such a message is kept. Never an imported turn.
 */
export function outputSince(
  messages: readonly MessageInfo[],
  prompt: string,
): string | null {
  const isUser = (m: MessageInfo) => m.type === "user";
  let start = messages.findLastIndex((m) => isUser(m) && m.text === prompt);
  if (start < 0) start = messages.findLastIndex(isUser);
  const texts: string[] = [];
  let part: MessageInfo[] = [];
  const close = () => {
    const text = lastAssistantText(part);
    if (text !== null) texts.push(text.trim());
    part = [];
  };
  for (const m of messages.slice(start + 1)) {
    if (isUser(m)) close();
    else part.push(m);
  }
  const last = lastAssistantText(part);
  if (texts.length === 0) return last;
  if (last !== null) texts.push(last.trim());
  return texts.join("\n\n");
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** The ids in a tool's answer. */
export function idsIn(answer: unknown): string[] {
  return (JSON.stringify(answer ?? null).match(UUID) ?? []).map((id) =>
    id.toLowerCase(),
  );
}

/**
 * The ids answered by the tool calls after the text lastAssistantText gives.
 * A model often says what it will do and calls the tool in one message, and
 * then ends with no more text.
 */
export function idsAfterLastText(messages: readonly MessageInfo[]): string[] {
  const ids: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.type === "user") break;
    if (m?.type !== "assistant" || !Array.isArray(m.content)) continue;
    for (let j = m.content.length - 1; j >= 0; j--) {
      const c = m.content[j];
      if (c?.type === "text" && (c.text ?? "").trim() !== "") return ids;
      if (c?.type === "tool" && c.state?.status === "completed")
        ids.push(...idsIn(c.state.content));
    }
  }
  return [];
}

/**
 * The reply to the latest prompt: the assistant text after the last user
 * message. A session made by importSession holds the earlier bot turns as
 * assistant messages; they are history, not part of this reply. Only a
 * `user` message (session.prompt, or an imported user turn) starts a reply:
 * OpenCode's other messages (synthetic, system, idle, agent-selected, ...)
 * can come mid-reply and do not.
 */
export function replyText(messages: readonly MessageInfo[]): string {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.type === "user") {
      start = i + 1;
      break;
    }
  }
  return messages
    .slice(start)
    .filter((m) => m.type === "assistant" && Array.isArray(m.content))
    .flatMap((m) =>
      (m.content ?? [])
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? ""),
    )
    .join("");
}

/**
 * How long one wait request may stay open. Node's fetch gives up on a
 * response after 300 seconds (undici's headers timeout), so a run longer
 * than five minutes used to fail as harness_unavailable; each request now
 * ends before that and the wait is asked again.
 */
export const WAIT_STEP_MS = 240_000;

/**
 * Waits until `waitOnce` resolves, asking again whenever one request reaches
 * `stepMs` without an answer. Rejects with `signal`'s reason when it aborts,
 * and with HarnessError("unavailable") when a request fails otherwise.
 */
export async function waitInSteps(
  waitOnce: (step: AbortSignal) => Promise<unknown>,
  signal: AbortSignal,
  stepMs = WAIT_STEP_MS,
): Promise<void> {
  for (;;) {
    if (signal.aborted) throw signal.reason;
    const step = AbortSignal.timeout(stepMs);
    try {
      await waitOnce(AbortSignal.any([signal, step]));
      return;
    } catch (err) {
      if (signal.aborted) throw signal.reason ?? err;
      if (step.aborted) continue;
      throw new HarnessError("unavailable");
    }
  }
}

export function createHarnessClient(
  options: HarnessClientOptions,
): HarnessClient {
  const doFetch = options.fetch ?? fetch;
  const auth =
    "Basic " + Buffer.from(`opencode:${options.password}`).toString("base64");
  const client = OpenCode.make({
    baseUrl: options.baseUrl,
    headers: { authorization: auth },
  });
  const tracer = () => getTracer("harness");

  const workspace = async (
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> =>
    withSpan(
      tracer(),
      "harness.workspace",
      {},
      async (span) => {
        let res: Response;
        try {
          res = await doFetch(new URL(path, options.workspaceUrl), {
            method,
            headers: {
              authorization: `Bearer ${options.workspaceToken}`,
              ...(body === undefined
                ? {}
                : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(15_000),
          });
        } catch {
          throw new HarnessError("unavailable");
        }
        span.setAttribute("http.status_code", res.status);
        return res;
      },
      SpanKind.CLIENT,
    );

  const errorCode = async (res: Response): Promise<string | undefined> => {
    try {
      return ((await res.json()) as { error?: string }).error;
    } catch {
      return undefined;
    }
  };

  const oc = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HarnessError) throw err;
      throw new HarnessError("unavailable");
    }
  };

  const messages = async (sessionID: string): Promise<MessageInfo[]> => {
    // `limit` is capped at 200 and `order` cannot be combined with `cursor` (C6).
    const all: MessageInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      const out = await client.message.list({
        sessionID,
        ...(cursor ? { cursor } : { order: "asc", limit: 200 }),
      });
      all.push(...(out.data as unknown as MessageInfo[]));
      cursor = out.cursor.next ?? undefined;
      if (!cursor || out.data.length === 0) break;
    }
    return all;
  };

  return {
    async createDirectory(runId, conversation) {
      const res = await workspace("POST", "/v1/sessions", {
        runId,
        ...(conversation === undefined ? {} : { conversation }),
      });
      if (res.status === 201)
        return ((await res.json()) as { directory: string }).directory;
      const code = await errorCode(res);
      if (code === "exists") throw new HarnessError("exists");
      if (code === "too_large") throw new HarnessError("too_large");
      throw new HarnessError("unavailable");
    },
    async checkDirectory(runId) {
      const res = await workspace("POST", `/v1/sessions/${runId}/check`);
      if (res.status === 200) return;
      if (res.status === 409) throw new HarnessError("refused");
      throw new HarnessError("unavailable");
    },
    async removeDirectory(runId) {
      const res = await workspace("DELETE", `/v1/sessions/${runId}`);
      if (res.status !== 204) throw new HarnessError("unavailable");
    },
    async listDirectories() {
      const res = await workspace("GET", "/v1/sessions");
      if (res.status !== 200) throw new HarnessError("unavailable");
      return ((await res.json()) as { runIds: string[] }).runIds;
    },
    addMcp: (directory, token) =>
      oc(() =>
        client.experimental.mcp.add({
          server: "brokk",
          location: { directory },
          config: {
            type: "remote",
            url: options.toolServerUrl,
            oauth: false,
            codemode: false,
            headers: { "X-Run-Token": token },
          },
        } as Parameters<typeof client.experimental.mcp.add>[0]),
      ),
    removeMcp: (directory) =>
      oc(() =>
        client.experimental.mcp.remove({
          server: "brokk",
          location: { directory },
        }),
      ),
    hasAgent: (directory, agent) =>
      oc(async () => {
        const out = await client.agent.list({ location: { directory } });
        return out.data.some((a) => a.id === agent);
      }),
    createSession: ({ agent, directory, title }) =>
      oc(
        async () =>
          (
            await client.session.create({
              agent,
              location: { directory },
              title,
            })
          ).id,
      ),
    importSession: (input) =>
      oc(async () => {
        const t0 = Date.now() - 60_000 - input.turns.length * 1000;
        const model = { id: "qwen", providerID: "llama" };
        const msgs: unknown[] = [];
        let i = 0;
        if (input.summary !== null) {
          // OpenCode 2.3.0 refuses an imported "compaction" message, so the
          // checkpoint goes in as the first user message. It was written by
          // the model from chat text, so it is quoted data like the rest.
          msgs.push({
            id: openCodeId("msg"),
            time: { created: t0 + i++ * 1000 },
            type: "user",
            text:
              "Summary of the earlier part of this conversation:\n" +
              quoteText("checkpoint", input.summary),
          });
        }
        for (const turn of input.turns) {
          const at = t0 + i++ * 1000;
          msgs.push(
            turn.role === "user"
              ? {
                  id: openCodeId("msg"),
                  time: { created: at },
                  type: "user",
                  text: turn.text,
                }
              : {
                  id: openCodeId("msg"),
                  time: { created: at, completed: at + 500 },
                  type: "assistant",
                  agent: input.agent,
                  model,
                  content: [{ type: "text", text: turn.text }],
                  finish: "stop",
                },
          );
        }
        const info = {
          id: openCodeId("ses"),
          projectID: "global",
          agent: input.agent,
          cost: 0,
          tokens: {
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          title: input.title,
          time: { created: t0, updated: t0 + i * 1000 },
          location: { directory: input.directory },
        };
        // The run's directory goes with the request, as for session.create:
        // OpenCode ignores `info.location` and would otherwise put the
        // session in its own working directory, where the run's MCP server
        // is not, so the session would be offered no brokk tool. (Found in
        // Phase 9; the harness boundary test checks it.)
        const imported = await client.experimental.session.import({
          location: { directory: input.directory },
          info,
          messages: msgs,
        } as unknown as Parameters<
          typeof client.experimental.session.import
        >[0]);
        return imported.id;
      }),
    prompt: (sessionID, text) =>
      oc(async () => {
        await client.session.prompt({ sessionID, text });
      }),
    steer: (sessionID, text) =>
      oc(async () => {
        await client.session.prompt({ sessionID, text, delivery: "steer" });
      }),
    waitIdle: (sessionID, signal) =>
      waitInSteps(
        (step) =>
          client.experimental.session.wait({ sessionID }, { signal: step }),
        signal,
      ),
    interrupt: (sessionID) =>
      oc(async () => {
        await client.session.interrupt({ sessionID });
      }),
    followText(sessionID, onText, signal) {
      let connect: () => void = () => {};
      const connected = new Promise<void>((r) => (connect = r));
      const ended = (async () => {
        let wrote = false;
        try {
          // One event stream for all sessions: only this session's pieces.
          for await (const e of client.event.subscribe({
            types: ["session.text.delta", "session.inbox.delivered"],
            signal,
          })) {
            if (e.type === "server.connected") connect();
            else if (
              e.type === "session.text.delta" &&
              e.data.sessionID === sessionID
            ) {
              wrote = true;
              onText(e.data.delta);
            } else if (
              e.type === "session.inbox.delivered" &&
              e.data.sessionID === sessionID &&
              wrote
            ) {
              // The model has read a steering message: what it writes next
              // is a new paragraph, as in outputSince.
              wrote = false;
              onText("\n\n");
            }
          }
        } catch {
          // Aborted at the run's end, or the stream broke: currentText is
          // still read, so the reply arrives either way.
        } finally {
          connect();
        }
      })();
      return { connected, ended };
    },
    currentText: (sessionID) =>
      oc(async () => replyText(await messages(sessionID))),
    result: (sessionID, prompt) =>
      oc(async () => {
        const [info, list] = await Promise.all([
          client.session.get({ sessionID }),
          messages(sessionID),
        ]);
        const s = info as unknown as {
          outcome?: SessionOutcome;
          tokens?: { input: number; output: number; reasoning: number };
        };
        return {
          outcome: s.outcome ?? "unknown",
          output:
            prompt === undefined
              ? lastAssistantText(list)
              : outputSince(list, prompt),
          madeAfterOutput: idsAfterLastText(list),
          tokens: s.tokens
            ? {
                input: s.tokens.input,
                output: s.tokens.output,
                reasoning: s.tokens.reasoning,
              }
            : null,
        };
      }),
    removeSession: (sessionID) =>
      oc(() => client.session.remove({ sessionID })),
    async sessionExists(sessionID) {
      try {
        await client.session.get({ sessionID });
        return true;
      } catch {
        return false;
      }
    },
    listSessions: () =>
      oc(async () => {
        const ids: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 50; page++) {
          const out = await client.session.list({
            limit: 200,
            ...(cursor ? { cursor } : {}),
          });
          ids.push(...out.data.map((s) => s.id));
          const next = out.cursor.next as unknown;
          cursor = typeof next === "string" ? next : undefined;
          if (!cursor || out.data.length === 0) break;
        }
        return ids;
      }),
  };
}
