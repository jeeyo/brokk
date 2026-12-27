// Test only: an in-process double of brokk-harness that implements the
// HarnessClient calls the worker makes. Its "model" follows a script per
// agent and calls brokk's real tool server through MCP (in process, with the
// run token the worker added for the directory), so the token check, the
// origin check and the tools are the real ones.
//
// The harness-boundary tests run the real OpenCode 2.3.0 instead
// (harness.test.ts, `pnpm --filter @brokk/core test:harness`).

import { randomUUID } from "node:crypto";
import {
  HarnessError,
  idsIn,
  replyText,
  type FollowedText,
  type HarnessClient,
  type ImportInput,
  type SessionResult,
} from "./client.js";

type AssistantText = { type: string; text?: string };
import { TOKEN_HEADER } from "./tool-server.js";

/** One step of the fake model. */
export type FakeStep =
  | { tool: string; args?: Record<string, unknown>; force?: boolean }
  | { text: string }
  /** Pause mid-reply, so the worker's stream reads the text so far. */
  | { waitMs: number }
  | { hang: true }
  /** Goes on once the owner's next steering message has come. */
  | { awaitSteer: true }
  | { fail: true };

export interface FakeToolResult {
  tool: string;
  offered: boolean;
  isError: boolean;
  text: string;
}

export interface FakeSession {
  id: string;
  agent: string;
  directory: string;
  title: string;
  imported: ImportInput | null;
  prompts: string[];
  /** Messages given to the session while it was at work (steer). */
  steers: string[];
  offered: string[];
  toolResults: FakeToolResult[];
  text: string;
  /** The ids tools answered with since the last text (SessionResult). */
  madeAfterText: string[];
  /**
   * Whether the latest reply has completed. As in OpenCode 2.3.0, the
   * message list has no text for a reply until then; only followText has
   * its pieces as they are written.
   */
  complete: boolean;
  outcome: SessionResult["outcome"];
  done: Promise<void>;
  removed: boolean;
}

export interface FakeHarnessOptions {
  /** The tool server's fetch-style handler. */
  toolServer: (request: Request) => Promise<Response>;
  /** Steps for the next session of an agent; called once per session. */
  script: (agent: string, session: FakeSession) => FakeStep[];
}

export class FakeHarness implements HarnessClient {
  readonly directories = new Map<
    string,
    { conversation: string | undefined; extra: string[] }
  >();
  readonly sessions = new Map<string, FakeSession>();
  readonly mcp = new Map<string, string>();
  /** Every session ever created, in order, also after removal. */
  readonly history: FakeSession[] = [];
  /** Makes the check refuse these run ids, as for a symlink or a second file. */
  readonly refuse = new Set<string>();
  /** When set, every OpenCode call fails as if brokk-harness were down. */
  down = false;
  /**
   * Whether followText gets the reply's pieces, as OpenCode's event stream
   * does; off, as a broken event stream, only currentText has the text.
   */
  textEvents = true;
  /** Followers of each session's text (followText). */
  private readonly followers = new Map<string, Set<(text: string) => void>>();
  private readonly opts: FakeHarnessOptions;
  private readonly interrupts = new Map<string, () => void>();

  constructor(opts: FakeHarnessOptions) {
    this.opts = opts;
  }

  private up(): void {
    if (this.down) throw new HarnessError("unavailable");
  }

  private dir(runId: string): string {
    return `/work/s/${runId}`;
  }

  async createDirectory(runId: string, conversation?: string): Promise<string> {
    this.up();
    if (this.directories.has(runId)) throw new HarnessError("exists");
    if (
      conversation !== undefined &&
      Buffer.byteLength(conversation) > 8 * 1024 * 1024
    ) {
      throw new HarnessError("too_large");
    }
    this.directories.set(runId, { conversation, extra: [] });
    return this.dir(runId);
  }

  async checkDirectory(runId: string): Promise<void> {
    this.up();
    const d = this.directories.get(runId);
    if (!d) throw new HarnessError("unavailable");
    if (this.refuse.has(runId) || d.extra.length > 0)
      throw new HarnessError("refused");
  }

  async removeDirectory(runId: string): Promise<void> {
    this.directories.delete(runId);
  }

  async listDirectories(): Promise<string[]> {
    return [...this.directories.keys()];
  }

  async addMcp(directory: string, token: string): Promise<void> {
    this.up();
    this.mcp.set(directory, token);
  }

  async removeMcp(directory: string): Promise<void> {
    this.mcp.delete(directory);
  }

  async hasAgent(): Promise<boolean> {
    this.up();
    return true;
  }

  private newSession(
    agent: string,
    directory: string,
    title: string,
    imported: ImportInput | null,
  ): string {
    const s: FakeSession = {
      id: `ses_${randomUUID().replace(/-/g, "").slice(0, 26)}`,
      agent,
      directory,
      title,
      imported,
      prompts: [],
      steers: [],
      offered: [],
      toolResults: [],
      text: "",
      madeAfterText: [],
      complete: false,
      outcome: "unknown",
      done: Promise.resolve(),
      removed: false,
    };
    this.sessions.set(s.id, s);
    this.history.push(s);
    return s.id;
  }

  async createSession(input: {
    agent: string;
    directory: string;
    title: string;
  }): Promise<string> {
    this.up();
    return this.newSession(input.agent, input.directory, input.title, null);
  }

  async importSession(input: ImportInput): Promise<string> {
    this.up();
    return this.newSession(input.agent, input.directory, input.title, input);
  }

  async prompt(sessionId: string, text: string): Promise<void> {
    this.up();
    const s = this.sessions.get(sessionId);
    if (!s) throw new HarnessError("unavailable");
    s.prompts.push(text);
    s.complete = false;
    s.done = this.play(s, this.opts.script(s.agent, s)).finally(() => {
      s.complete = true;
    });
  }

  async steer(sessionId: string, text: string): Promise<void> {
    this.up();
    const s = this.sessions.get(sessionId);
    if (!s) throw new HarnessError("unavailable");
    s.steers.push(text);
    if (!s.complete) return;
    // An idle session starts on it, as for a prompt.
    s.complete = false;
    s.done = this.play(s, this.opts.script(s.agent, s)).finally(() => {
      s.complete = true;
    });
  }

  private async mcpCall(
    s: FakeSession,
    method: string,
    params: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown }> {
    const token = this.mcp.get(s.directory) ?? "none";
    const res = await this.opts.toolServer(
      new Request("http://tools.example.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          [TOKEN_HEADER]: token,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  private async play(s: FakeSession, steps: FakeStep[]): Promise<void> {
    const list = await this.mcpCall(s, "tools/list", {});
    const tools =
      (list.body as { result?: { tools?: { name: string }[] } } | null)?.result
        ?.tools ?? [];
    s.offered = tools.map((t) => `brokk_${t.name}`);
    let read = 0;
    for (const step of steps) {
      if ("text" in step) {
        s.text += step.text;
        if (step.text.trim() !== "") s.madeAfterText = [];
        for (const f of this.followers.get(s.id) ?? []) f(step.text);
      } else if ("waitMs" in step) {
        await new Promise((r) => setTimeout(r, step.waitMs));
      } else if ("awaitSteer" in step) {
        while (s.steers.length <= read)
          await new Promise((r) => setTimeout(r, 5));
        read++;
        if (s.text !== "") {
          s.text += "\n\n";
          for (const f of this.followers.get(s.id) ?? []) f("\n\n");
        }
      } else if ("fail" in step) {
        s.outcome = "failed";
        return;
      } else if ("hang" in step) {
        await new Promise<void>((resolve) =>
          this.interrupts.set(s.id, resolve),
        );
        s.outcome = "interrupted";
        return;
      } else {
        const offered = s.offered.includes(`brokk_${step.tool}`);
        if (!offered && !step.force) {
          // OpenCode answers the model itself: the tool does not exist.
          s.toolResults.push({
            tool: step.tool,
            offered,
            isError: true,
            text: "not offered",
          });
          continue;
        }
        const r = await this.mcpCall(s, "tools/call", {
          name: step.tool,
          arguments: step.args ?? {},
          _meta: { "ai.opencode/sessionID": s.id },
        });
        const result = (
          r.body as {
            result?: { isError?: boolean; content?: { text?: string }[] };
          } | null
        )?.result;
        s.toolResults.push({
          tool: step.tool,
          offered,
          isError: r.status !== 200 || result?.isError === true,
          text:
            r.status !== 200
              ? `http ${r.status}`
              : (result?.content?.[0]?.text ?? ""),
        });
        if (r.status === 200 && result?.isError !== true)
          s.madeAfterText.push(...idsIn(result?.content));
      }
    }
    s.outcome = "succeeded";
  }

  async waitIdle(sessionId: string, signal: AbortSignal): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new HarnessError("unavailable");
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      s.done.then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, reject);
    });
  }

  async interrupt(sessionId: string): Promise<void> {
    this.interrupts.get(sessionId)?.();
    this.interrupts.delete(sessionId);
  }

  /**
   * The session's messages as OpenCode holds them: the imported summary and
   * turns, then each prompt, the last one followed by its reply, which has
   * no text until it completes.
   */
  messagesOf(s: FakeSession): { type: string; content?: AssistantText[] }[] {
    const out: { type: string; content?: AssistantText[] }[] = [];
    if (s.imported?.summary) out.push({ type: "user" });
    for (const t of s.imported?.turns ?? [])
      out.push(
        t.role === "user"
          ? { type: "user" }
          : { type: "assistant", content: [{ type: "text", text: t.text }] },
      );
    for (let i = 0; i < s.prompts.length; i++) out.push({ type: "user" });
    if (s.prompts.length > 0)
      out.push({
        type: "assistant",
        content: s.complete ? [{ type: "text", text: s.text }] : [],
      });
    return out;
  }

  followText(
    sessionId: string,
    onText: (text: string) => void,
    signal: AbortSignal,
  ): FollowedText {
    const ended = new Promise<void>((resolve) => {
      if (!this.textEvents || signal.aborted) return resolve();
      let set = this.followers.get(sessionId);
      if (!set) {
        set = new Set();
        this.followers.set(sessionId, set);
      }
      set.add(onText);
      signal.addEventListener(
        "abort",
        () => {
          set.delete(onText);
          resolve();
        },
        { once: true },
      );
    });
    return { connected: Promise.resolve(), ended };
  }

  /** As the real client: the reply to the latest prompt, read from the messages. */
  async currentText(sessionId: string): Promise<string> {
    const s = this.sessions.get(sessionId);
    return s ? replyText(this.messagesOf(s)) : "";
  }

  async result(sessionId: string): Promise<SessionResult> {
    const s = this.sessions.get(sessionId);
    if (!s) throw new HarnessError("unavailable");
    const chars = s.prompts.join("").length;
    return {
      outcome: s.outcome,
      output: s.text === "" ? null : s.text,
      madeAfterOutput: s.text === "" ? [] : s.madeAfterText,
      tokens: {
        input: Math.ceil(chars / 3),
        output: Math.ceil(s.text.length / 3),
        reasoning: 0,
      },
    };
  }

  async removeSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (s) s.removed = true;
    this.interrupts.get(sessionId)?.();
    this.sessions.delete(sessionId);
  }

  async sessionExists(sessionId: string): Promise<boolean> {
    return this.sessions.has(sessionId);
  }

  async listSessions(): Promise<string[]> {
    return [...this.sessions.keys()];
  }
}
