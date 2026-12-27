// A Google Reader item as an event (Phase 10 addendum, "Article to event"):
// the feed is the chat (kind `feed`), the author the sender, and the body
// the title, the link and the full text turned from HTML into plain text,
// cut at ARTICLE_TEXT_MAX characters.

import {
  ARTICLE_TEXT_MAX,
  FRESHRSS_INTEGRATION,
  type IntegrationEvent,
} from "@brokk/integration-api";
import type { GreaderItem } from "./greader.js";

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n =
        code[1] === "x" || code[1] === "X"
          ? parseInt(code.slice(2), 16)
          : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff
        ? String.fromCodePoint(n)
        : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** HTML as plain text: scripts and styles dropped, blocks as lines. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|pre|section|article)>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ");
  return decodeEntities(text)
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function link(item: GreaderItem): string | undefined {
  return (
    item.canonical?.find((l) => l.href)?.href ??
    item.alternate?.find((l) => l.href)?.href
  );
}

/** The item's publication time; its crawl time when it has none. */
export function itemTime(item: GreaderItem): Date {
  if (typeof item.published === "number" && item.published > 0)
    return new Date(item.published * 1000);
  const crawl = Number(item.crawlTimeMsec);
  return new Date(Number.isFinite(crawl) && crawl > 0 ? crawl : Date.now());
}

/** The item's crawl time in seconds, for the polling position. */
export function crawlSeconds(item: GreaderItem): number | undefined {
  const crawl = Number(item.crawlTimeMsec);
  return Number.isFinite(crawl) && crawl > 0 ? crawl / 1000 : undefined;
}

/** An event for the item (the poller adds the account), or undefined for an item without an id or feed. */
export function itemToEvent(
  item: GreaderItem,
): Omit<IntegrationEvent, "account"> | undefined {
  const feed = item.origin?.streamId;
  if (typeof item.id !== "string" || !item.id || !feed) return undefined;
  const title =
    htmlToText(item.title ?? "").replace(/\s+/g, " ") || "(no title)";
  const href = link(item);
  const text = htmlToText(item.content?.content ?? item.summary?.content ?? "");
  const head = href ? `${title}\n${href}` : title;
  const body = `${head}\n\n${text}`.slice(0, ARTICLE_TEXT_MAX);
  const author = item.author?.trim() || undefined;
  return {
    integration: FRESHRSS_INTEGRATION,
    externalId: item.id,
    chatId: feed,
    chatKind: "feed",
    chatName: item.origin?.title?.trim() || null,
    senderId: author ?? feed,
    senderName: author ?? item.origin?.title?.trim() ?? null,
    fromOwner: false,
    mentionsOwner: false,
    editOf: null,
    kind: "article",
    body,
    mediaRef: null,
    sentAt: itemTime(item),
  };
}
