// Maps LINE messages and operations to brokk's event shape.

import {
  LINE_INTEGRATION,
  editExternalId,
  mediaRefFor,
  unreadableExternalId,
  unsendExternalId,
} from "@brokk/integration-api";
import type { ChatKind, EventKind } from "@brokk/db/schema";
import {
  kindOfMid,
  midKind,
  timeOf,
  type LineEvent,
  type LineMessage,
  type RawMessage,
  type RawOperation,
} from "./line-client.js";

/** LINE's content types by number (linejs-types ContentType). */
const CONTENT_TYPE_NAMES = [
  "NONE",
  "IMAGE",
  "VIDEO",
  "AUDIO",
  "HTML",
  "PDF",
  "CALL",
  "STICKER",
  "PRESENCE",
  "GIFT",
  "GROUPBOARD",
  "APPLINK",
  "LINK",
  "CONTACT",
  "FILE",
  "LOCATION",
  "POSTNOTIFICATION",
  "RICH",
  "CHATEVENT",
  "MUSIC",
  "PAYMENT",
  "EXTIMAGE",
  "FLEX",
] as const;

export function contentTypeName(value: unknown): string {
  if (typeof value === "number") return CONTENT_TYPE_NAMES[value] ?? "OTHER";
  if (typeof value === "string" && value) return value;
  return "NONE";
}

/** LINE operation types by number, for the ones brokk-line acts on. */
const OP_TYPES: Readonly<Record<number, string>> = {
  25: "SEND_MESSAGE",
  26: "RECEIVE_MESSAGE",
  64: "DESTROY_MESSAGE",
  65: "NOTIFIED_DESTROY_MESSAGE",
  158: "EDIT_MESSAGE",
  159: "NOTIFIED_EDIT_MESSAGE",
};

export function operationTypeName(value: unknown): string {
  if (typeof value === "number") return OP_TYPES[value] ?? String(value);
  return String(value);
}

export type OperationKind = "message" | "edit" | "unsend" | "other";

export function operationKind(op: RawOperation): OperationKind {
  switch (operationTypeName(op.type)) {
    case "SEND_MESSAGE":
    case "RECEIVE_MESSAGE":
      return "message";
    case "EDIT_MESSAGE":
    case "NOTIFIED_EDIT_MESSAGE":
      return "edit";
    case "DESTROY_MESSAGE":
    case "NOTIFIED_DESTROY_MESSAGE":
      return "unsend";
    default:
      return "other";
  }
}

/** The kind and body for a message's content (the addendum's kinds table). */
export function kindAndBody(raw: RawMessage): {
  kind: EventKind;
  body: string | null;
} {
  switch (contentTypeName(raw.contentType)) {
    case "NONE":
      return typeof raw.text === "string" && raw.text !== ""
        ? { kind: "text", body: raw.text }
        : { kind: "other", body: null };
    case "IMAGE":
      return { kind: "image", body: null };
    case "STICKER":
      return { kind: "sticker", body: null };
    case "AUDIO":
      return { kind: "audio", body: null };
    case "VIDEO":
      return { kind: "video", body: null };
    case "FILE":
      // The file name is not stored.
      return { kind: "file", body: null };
    case "LOCATION": {
      // Title and address on two lines; never the coordinates.
      const parts = [raw.location?.title, raw.location?.address].filter(
        (p): p is string => typeof p === "string" && p.trim() !== "",
      );
      return { kind: "location", body: parts.length ? parts.join("\n") : null };
    }
    default:
      return { kind: "other", body: null };
  }
}

/** Display names, looked up through LINEJS's read-only lookups. */
export interface NameLookup {
  chatName(chatId: string): Promise<string | null>;
  contactName(mid: string): Promise<string | null>;
}

export interface ChatRef {
  chatId: string;
  chatKind: ChatKind;
  /** LINE's kind, for the name lookup. */
  lineKind: "USER" | "ROOM" | "GROUP";
}

/**
 * The chat a message belongs to: the group or room (`to`), or for a
 * one-to-one chat the other person. Null for OpenChat and anything else.
 */
export function chatOf(raw: RawMessage, isMine: boolean): ChatRef | null {
  const lineKind = midKind(raw.toType);
  if (!lineKind) return null;
  if (lineKind === "USER") {
    return {
      chatId: isMine ? raw.to : raw.from,
      chatKind: "direct",
      lineKind,
    };
  }
  return { chatId: raw.to, chatKind: "group", lineKind };
}

async function chatNameFor(
  chat: ChatRef,
  names: NameLookup,
): Promise<string | null> {
  return chat.lineKind === "USER"
    ? names.contactName(chat.chatId)
    : names.chatName(chat.chatId);
}

export function mentionsOwner(
  message: LineMessage,
  ownMid: string | null,
): boolean {
  return message.mentions.some(
    (m) => m.all || (ownMid !== null && m.mid === ownMid),
  );
}

/** The event for a new message. Null for a chat brokk does not read. */
export async function messageEvent(
  message: LineMessage,
  ctx: {
    ownMid: string | null;
    names: NameLookup;
    /** When the message reached brokk-line: the day of its media_ref. */
    arrivedAt: Date;
    /** The operation's time, used when the message has none. */
    fallbackTime: Date;
  },
): Promise<LineEvent | null> {
  const raw = message.raw;
  const chat = chatOf(raw, message.isMine);
  if (!chat) return null;
  const { kind, body } = kindAndBody(raw);
  const externalId = String(raw.id);
  const [chatName, senderName] = await Promise.all([
    chatNameFor(chat, ctx.names),
    ctx.names.contactName(raw.from),
  ]);
  return {
    integration: LINE_INTEGRATION,
    externalId,
    chatId: chat.chatId,
    chatKind: chat.chatKind,
    chatName,
    senderId: raw.from,
    senderName,
    fromOwner: message.isMine,
    mentionsOwner: mentionsOwner(message, ctx.ownMid),
    editOf: null,
    kind,
    body,
    mediaRef: kind === "image" ? mediaRefFor(externalId, ctx.arrivedAt) : null,
    sentAt: timeOf(raw.createdTime) ?? ctx.fallbackTime,
  };
}

/** The time of an edit in ms: LINEJS's updatedTime, else the operation's time. */
export function editTime(raw: RawMessage, fallback: Date): Date {
  const fromMetadata = raw.contentMetadata?.UPDATED_TIME;
  return timeOf(fromMetadata) ?? timeOf(raw.updatedTime) ?? fallback;
}

/** An edit: a separate event naming the original, with the new text. */
export async function editEvent(
  message: LineMessage,
  ctx: { ownMid: string | null; names: NameLookup; fallbackTime: Date },
): Promise<LineEvent | null> {
  const raw = message.raw;
  const chat = chatOf(raw, message.isMine);
  if (!chat) return null;
  const { kind, body } = kindAndBody(raw);
  const originalId = String(raw.id);
  const at = editTime(raw, ctx.fallbackTime);
  const [chatName, senderName] = await Promise.all([
    chatNameFor(chat, ctx.names),
    ctx.names.contactName(raw.from),
  ]);
  return {
    integration: LINE_INTEGRATION,
    externalId: editExternalId(originalId, at.getTime()),
    chatId: chat.chatId,
    chatKind: chat.chatKind,
    chatName,
    senderId: raw.from,
    senderName,
    fromOwner: message.isMine,
    mentionsOwner: mentionsOwner(message, ctx.ownMid),
    editOf: originalId,
    kind,
    body,
    mediaRef: null,
    sentAt: at,
  };
}

const USER_MID = /^u[0-9a-f]{32}$/;

/**
 * An unsend marker from a NOTIFIED_DESTROY_MESSAGE operation (or
 * DESTROY_MESSAGE, the account's own unsend from another device):
 * param1 is the chat, param2 the message id. LINE does not say who sent the
 * original; sender_id is param3 when it is a user id, the other person for a
 * one-to-one chat, else empty.
 */
export function unsendEvent(
  op: RawOperation,
  ctx: { ownMid: string | null; fallbackTime: Date },
): LineEvent | null {
  const chatId = op.param1 ?? "";
  const messageId = op.param2 ?? "";
  if (!chatId || !messageId) return null;
  const lineKind = kindOfMid(chatId);
  if (!lineKind) return null;
  const own = operationTypeName(op.type) === "DESTROY_MESSAGE";
  const senderId =
    own && ctx.ownMid
      ? ctx.ownMid
      : op.param3 && USER_MID.test(op.param3)
        ? op.param3
        : lineKind === "USER"
          ? chatId
          : "";
  return {
    integration: LINE_INTEGRATION,
    externalId: unsendExternalId(messageId),
    chatId,
    chatKind: lineKind === "USER" ? "direct" : "group",
    chatName: null,
    senderId,
    senderName: null,
    fromOwner: own,
    mentionsOwner: false,
    editOf: messageId,
    kind: "unsend",
    body: null,
    mediaRef: null,
    sentAt: timeOf(op.createdTime) ?? ctx.fallbackTime,
  };
}

/** A message that arrived but could not be decrypted (or mapped): kind only. */
export function unreadableEvent(
  raw: RawMessage,
  ctx: { ownMid: string | null; fallbackTime: Date },
): LineEvent | null {
  const isMine = ctx.ownMid !== null && raw.from === ctx.ownMid;
  const chat = chatOf(raw, isMine);
  if (!chat || !raw.id) return null;
  return {
    integration: LINE_INTEGRATION,
    externalId: unreadableExternalId(String(raw.id)),
    chatId: chat.chatId,
    chatKind: chat.chatKind,
    chatName: null,
    senderId: raw.from,
    senderName: null,
    fromOwner: isMine,
    mentionsOwner: false,
    editOf: null,
    kind: "unreadable",
    body: null,
    mediaRef: null,
    sentAt: timeOf(raw.createdTime) ?? ctx.fallbackTime,
  };
}

/** Caches names for one hour; a failed lookup (null) for five minutes. */
export class NameCache implements NameLookup {
  readonly #chats = new Map<string, { name: string | null; until: number }>();
  readonly #contacts = new Map<
    string,
    { name: string | null; until: number }
  >();

  constructor(
    private readonly lookup: NameLookup,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 3_600_000,
    private readonly failedTtlMs = 300_000,
  ) {}

  async #get(
    map: Map<string, { name: string | null; until: number }>,
    key: string,
    fetch: () => Promise<string | null>,
  ): Promise<string | null> {
    const t = this.now();
    const hit = map.get(key);
    if (hit && hit.until > t) return hit.name;
    let name: string | null;
    try {
      name = await fetch();
    } catch {
      name = null;
    }
    map.set(key, {
      name,
      until: t + (name === null ? this.failedTtlMs : this.ttlMs),
    });
    if (map.size > 10_000) {
      for (const [k, v] of map) if (v.until <= t) map.delete(k);
    }
    return name;
  }

  chatName(chatId: string): Promise<string | null> {
    return this.#get(this.#chats, chatId, () => this.lookup.chatName(chatId));
  }

  contactName(mid: string): Promise<string | null> {
    return this.#get(this.#contacts, mid, () => this.lookup.contactName(mid));
  }
}
