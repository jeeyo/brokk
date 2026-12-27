// Phase 9: small helpers for a bot's chat and its About page, kept apart
// from the pages so they can be tested without a browser.

import type { ApiConversationPage, ApiTurn, RunStatus } from "./api/phase3";

/** The longest owner turn (the core's TURN_MAX). */
export const TURN_MAX = 20_000;

/** The chat with `text` put in its input. */
export function askPath(botId: string, text: string): string {
  return `/bots/${botId}?ask=${encodeURIComponent(text)}`;
}

/** What the chat's query asks for: input text, a turn or an alert to show. */
export function chatQuery(search: string): {
  ask: string;
  seq: number | undefined;
  alertId: string | undefined;
} {
  const q = new URLSearchParams(search);
  const seq = Number(q.get("turn"));
  return {
    ask: (q.get("ask") ?? "").slice(0, TURN_MAX),
    seq: Number.isInteger(seq) && seq > 0 ? seq : undefined,
    alertId: q.get("alert") ?? undefined,
  };
}

/**
 * Merges a fresh newest page into the page on screen: the turns the screen
 * already shows (older ones) stay, and the fresh turns take over any the
 * screen guessed (the sent turn, with its real seq).
 */
export function mergePage(
  current: ApiConversationPage,
  latest: ApiConversationPage,
): ApiConversationPage {
  const fresh = new Set(latest.turns.map((t) => t.id));
  const older = current.turns.filter((t) => !fresh.has(t.id));
  const turns = [...older, ...latest.turns];
  return {
    conversation: latest.conversation,
    turns,
    cards: { ...current.cards, ...latest.cards },
    views: { ...current.views, ...latest.views },
    activeRun: latest.activeRun,
    hasOlder: (turns[0]?.seq ?? 0) > 1,
  };
}

/**
 * Whether two pages hold the same turns, cards and views: a poll that
 * changes nothing must not re-render the chat.
 */
export function samePage(
  a: ApiConversationPage,
  b: ApiConversationPage,
): boolean {
  if (a.turns.length !== b.turns.length) return false;
  for (let i = 0; i < a.turns.length; i++) {
    const x = a.turns[i];
    const y = b.turns[i];
    if (!x || !y || x.id !== y.id || x.seq !== y.seq) return false;
    // A post can be on screen before its run has ended.
    if (x.tookMs !== y.tookMs) return false;
  }
  return (
    JSON.stringify(a.cards) === JSON.stringify(b.cards) &&
    JSON.stringify(a.views) === JSON.stringify(b.views) &&
    a.activeRun?.runId === b.activeRun?.runId &&
    a.activeRun?.status === b.activeRun?.status &&
    a.conversation.waiting === b.conversation.waiting &&
    a.conversation.offerNew === b.conversation.offerNew
  );
}

const CAPABILITY_TEXT: Readonly<Record<string, string>> = {
  read: "reads its data when needed",
  events: "gets its new messages in timer, trigger and watch runs",
  action: "proposes changes for you to approve",
  use: "uses it in its sandbox",
};

/** A grant's capabilities in words. */
export function accessWords(capabilities: readonly string[]): string {
  if (capabilities.length === 0) return "No access";
  const text = [...capabilities]
    .sort()
    .map((c) => CAPABILITY_TEXT[c] ?? c)
    .join("; ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Phase 9: a finished tool call, in words, for the waiting reply. */
export function stepWords(tool: string): string {
  const name = tool.replace(/^brokk_/, "");
  if (name.startsWith("read_line_")) return "Read LINE";
  if (name.startsWith("read_caldav_")) return "Checked the calendar";
  // Phase 12: the Weather instance (brokk-prometheus).
  if (name.startsWith("read_weather_")) return "Checked the weather";
  if (name.startsWith("read_")) return "Read an integration";
  const words: Readonly<Record<string, string>> = {
    memory_search: "Searched its notes",
    memory_read: "Read a note",
    memory_write: "Saved a note",
    propose_action: "Proposed a calendar change",
    line_send_chats: "Checked where it may send",
    line_send: "Proposed a LINE message",
    schedules_list: "Listed its schedules",
    timer_create: "Proposed a timer",
    timer_edit: "Proposed a timer change",
    timer_delete: "Proposed removing a timer",
    trigger_create: "Proposed a trigger",
    trigger_edit: "Proposed a trigger change",
    trigger_delete: "Proposed removing a trigger",
    watch_create: "Proposed a watch",
    watch_edit: "Proposed a watch change",
    watch_delete: "Proposed removing a watch",
    setting_change: "Proposed a setting",
    instructions_change: "Proposed new instructions",
    bot_rename: "Proposed a new name",
    integration_access: "Asked for access",
    handoff_request: "Proposed a hand-off",
    shared_page_request: "Proposed a shared page",
    feed_post: "Posted to the feed",
    alert_raise: "Raised an alert",
    view_render: "Drew a view",
    view_image: "Looked at an image",
    web_search: "Searched the web",
    web_fetch: "Opened a web page",
    shell_run: "Ran a command",
  };
  return words[name] ?? "Used a tool";
}

/** Phase 9: the finished steps, repeats folded: "Read LINE ×2, Saved a note". */
export function stepsLine(tools: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const t of tools) {
    const w = stepWords(t);
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts].map(([w, n]) => (n > 1 ? `${w} ×${n}` : w)).join(", ");
}

/** "0:45", "3:07": seconds as minutes and seconds. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The owner run the chat follows: its stream, drawn as the waiting reply. */
export interface Live {
  runId: string;
  status: RunStatus;
  /** The reply so far; drawn above the run's first card, as it will be stored. */
  text: string;
  tools: string[];
  /** Runs ahead of this one while it is queued, this one included. */
  waitingFor: number | undefined;
  /**
   * When the run was queued, in this browser's clock, for the elapsed time.
   * From the server's `elapsedMs`, so opening the page again keeps the time.
   */
  since: number;
}

/** When the run was queued, from the server's elapsed time (or now, without it). */
export function sinceOf(elapsedMs: number | undefined, nowMs: number): number {
  return elapsedMs === undefined ? nowMs : nowMs - Math.max(0, elapsedMs);
}

/** A run starts being followed: nothing streamed yet. */
export function startLive(
  runId: string,
  status: RunStatus,
  elapsedMs: number | undefined,
  nowMs: number,
): Live {
  return {
    runId,
    status,
    text: "",
    tools: [],
    waitingFor: undefined,
    since: sinceOf(elapsedMs, nowMs),
  };
}

/** The live reply after a card was made: what the bot writes next is a new paragraph. */
export function liveOnCard(live: Live): Live {
  if (live.text.trim() === "") return live;
  return { ...live, text: `${live.text.trimEnd()}\n\n` };
}

/** What the composer's round button does. */
export type ComposerAction = "send" | "stop";

/**
 * While the bot answers, the button stops it when there is nothing to send;
 * with a text or a file it sends, and the message steers the answer.
 */
export function composerAction(
  busy: boolean,
  text: string,
  files: number,
): ComposerAction {
  return busy && text.trim() === "" && files === 0 ? "stop" : "send";
}

/**
 * The run's first card, which its reply goes above. A card made before the
 * owner's last message stays above that message, and the reply below it.
 */
export function firstCardOf(
  turns: readonly Pick<ApiTurn, "id" | "role" | "runId">[],
  runId: string | undefined,
): string | undefined {
  if (runId === undefined) return undefined;
  const last = turns.findLastIndex((t) => t.role === "owner");
  return turns
    .slice(last + 1)
    .find((t) => t.role === "card" && t.runId === runId)?.id;
}

/**
 * The live reply after a `status` event. The stream's first status carries
 * `elapsedMs`, which sets the clock. A run set aside to wait for its sandbox
 * starts its reply again in a new session, so what this attempt streamed
 * (text and steps) is dropped.
 */
export function liveOnStatus(
  live: Live,
  event: { status: RunStatus; elapsedMs?: number },
  nowMs: number,
): Live {
  const next: Live = { ...live, status: event.status };
  if (event.elapsedMs !== undefined)
    next.since = sinceOf(event.elapsedMs, nowMs);
  if (event.status === "waiting_sandbox") {
    next.text = "";
    next.tools = [];
  }
  return next;
}
