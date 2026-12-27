// What each push holds (Phase 6 addendum, "What a push may hold"). No chat
// text beyond the alert's own title: bot names and timer and trigger labels
// are written by the owner or confirmed on a card. The one exception, at
// the owner's request: a bot message push carries a short preview of the
// bot's own message.

import type { PushMessage } from "./send.js";

export const PUSH_TITLE_MAX = 80;
export const PUSH_PREVIEW_MAX = 120;

/** A bot message as one plain line: Markdown marks dropped, whitespace collapsed. */
export function previewOf(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function alertPush(a: {
  alertId: string;
  title: string | null;
  botName: string;
  /** Phase 9: the bot whose conversation shows the alert, when it does. */
  botId?: string | undefined;
}): PushMessage {
  return {
    kind: "alert",
    title: cut(a.title?.trim() || "New alert", PUSH_TITLE_MAX),
    body: `From ${a.botName}. Open brokk to read it.`,
    url: a.botId
      ? `/bots/${a.botId}?alert=${a.alertId}`
      : `/alerts?focus=${a.alertId}`,
    tag: `alert-${a.alertId}`,
  };
}

export function disconnectPush(): PushMessage {
  return {
    kind: "disconnect",
    title: "LINE is disconnected",
    body: "No heartbeat for 10 minutes. Messages sent now may be missing.",
    url: "/integrations",
    tag: "line-disconnect",
  };
}

export function pausePush(p: {
  kind: "timer" | "trigger" | "watch";
  id: string;
  botId: string;
  botName: string;
  label: string;
}): PushMessage {
  return {
    kind: "pause",
    title: `${p.kind.charAt(0).toUpperCase()}${p.kind.slice(1)} paused`,
    body: `${p.botName}'s ${p.kind} ${p.label} failed 3 times in a row.`,
    url: `/bots/${p.botId}`,
    tag: `pause-${p.id.replace(/-/g, "").slice(0, 8)}`,
  };
}

/**
 * A bot's new message in its conversation: an owner run's reply, a timer or
 * trigger run's post, or a handed task's result. The bot's name and a short
 * preview of the message. One tag per message, so each stays in the tray
 * rather than replacing the bot's earlier one.
 */
export function messagePush(m: {
  botId: string;
  botName: string;
  text: string;
  messageId: string;
}): PushMessage {
  const preview = previewOf(m.text);
  return {
    kind: "message",
    title: cut(m.botName.trim() || "brokk", PUSH_TITLE_MAX),
    body: preview
      ? cut(preview, PUSH_PREVIEW_MAX)
      : "New message. Open brokk to read it.",
    url: `/bots/${m.botId}`,
    tag: `message-${m.messageId.replace(/-/g, "").slice(0, 12)}`,
  };
}

export function testPush(): PushMessage {
  return {
    kind: "test",
    title: "Test notification",
    body: "Notifications from brokk work on this device.",
    url: "/alerts",
    tag: "test",
  };
}
