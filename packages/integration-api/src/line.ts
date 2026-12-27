// What brokk-line, its fake and brokk-core share about LINE: the
// declaration, the event id forms and the media file names.
import { createHash } from "node:crypto";
import {
  INTERFACE_VERSION,
  type CapabilityDeclaration,
  type ActionDescription,
  type ReadDescription,
} from "./types.js";

export const LINE_INTEGRATION = "line";

/** The reads brokk-line answers itself. */
export const FETCH_IMAGE = "fetch_image";
/**
 * Fetches from LINE what arrived since the last check-in, stores it as
 * events and answers when that is done (`{ stored }`). brokk-core asks
 * before a bot reads LINE and before a timer run, so brokk-line need not
 * stay connected (BROKK_LINE_MODE=checkin), which keeps LINE's
 * notifications on the owner's phone. When always connected, it answers at
 * once.
 */
export const CHECK_IN = "check_in";

export interface CheckInResult {
  /** Events handed to the database by this check-in. */
  stored: number;
  mode: "checkin" | "live";
}

/**
 * Sends one text message to one chat, as the owner. The proposal id is the
 * repeat key: a call with an id that was sent answers `already_applied`, and
 * one whose earlier outcome is unknown answers `unconfirmed` and sends
 * nothing. So the same id never sends twice. `refused`: LINE does not take
 * this message, and nothing was sent. `plain_only`: the same, because the chat
 * takes no encrypted messages; with `allowPlain` it is then sent without
 * end-to-end encryption. It is always tried encrypted first.
 */
export const SEND_MESSAGE = "send_message";

/** The longest message brokk sends: short enough to read whole on a card. */
export const LINE_TEXT_MAX = 2000;

/** The most people one message mentions. */
export const LINE_MENTIONS_MAX = 20;

/** One person tagged in a message: `text.slice(start, end)` is "@" and their name. */
export interface LineMention {
  start: number;
  end: number;
  /** The person's LINE id. */
  userId: string;
}

const PERSON_ID = /^u[0-9a-f]{32}$/;

/**
 * Checks mentions against the text they belong to: in order, apart, each on an
 * "@". Undefined when one is wrong. Drops any other field.
 */
export function checkMentions(
  text: string,
  value: unknown,
): LineMention[] | undefined {
  if (!Array.isArray(value) || value.length > LINE_MENTIONS_MAX)
    return undefined;
  const out: LineMention[] = [];
  let after = 0;
  for (const m of value as (Partial<LineMention> | null)[]) {
    const { start, end, userId } = m ?? {};
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      typeof userId !== "string" ||
      !PERSON_ID.test(userId)
    )
      return undefined;
    const [s, e] = [start as number, end as number];
    if (s < after || e < s + 2 || e > text.length || text[s] !== "@")
      return undefined;
    out.push({ start: s, end: e, userId });
    after = e;
  }
  return out;
}

export interface SentMessage {
  /** LINE's id: the external id of the event when the message syncs back. */
  messageId: string;
  /** Whether it went out end-to-end encrypted. Absent on a repeat. */
  encrypted?: boolean;
}

export const SEND_MESSAGE_ACTION: ActionDescription = {
  name: SEND_MESSAGE,
  input: {
    chatId: { type: "string", required: true, max: 200 },
    text: { type: "string", required: true, max: LINE_TEXT_MAX },
    allowPlain: { type: "boolean", required: false },
    /** JSON of LineMention[]; only in a group. */
    mentions: { type: "string", required: false, max: 4000 },
  },
  output: "json",
};

/** `YYYY/MM/DD/<sha-256 of the external id>`. */
export const MEDIA_REF_PATTERN = /^\d{4}\/\d{2}\/\d{2}\/[0-9a-f]{64}$/;

export const FETCH_IMAGE_READ: ReadDescription = {
  name: FETCH_IMAGE,
  input: { mediaRef: { type: "string", required: true } },
  output: "binary",
};

export const CHECK_IN_READ: ReadDescription = {
  name: CHECK_IN,
  input: {},
  output: "json",
};

/** What brokk-line (and its fake) answer on GET /v1/capabilities. */
export const LINE_DECLARATION: CapabilityDeclaration = {
  integration: LINE_INTEGRATION,
  title: "LINE",
  description:
    "Messages from your LINE chats and groups, for summaries and alerts. A bot can send only to the chats you pick for it, and you approve each message.",
  interfaceVersion: INTERFACE_VERSION,
  capabilities: ["events", "read", "action"],
  reads: [FETCH_IMAGE_READ, CHECK_IN_READ],
  actions: [SEND_MESSAGE_ACTION],
  purge: true,
  login: "qr",
  // brokk-line is not connected between check-ins, which keeps LINE's
  // notifications on the owner's phone: few check-ins, none at night.
  watch: {
    refresh: CHECK_IN,
    refreshTimeoutMs: 90_000,
    minMinutes: 15,
    hours: { from: "07:00", to: "23:00" },
  },
};

/**
 * The capabilities written to the `integrations` row by migration 0003: what
 * a bot can be granted on LINE as a whole. Not `action`: sending is granted
 * chat by chat (`bot_line_send_chats`).
 */
export const LINE_CAPABILITIES = ["events", "read"] as const;

/** External id of an edit: `<id>:edit:<updated time in ms>`. */
export function editExternalId(messageId: string, updatedAtMs: number): string {
  return `${messageId}:edit:${updatedAtMs}`;
}

/** External id of an unsend marker: `<id>:unsend`. */
export function unsendExternalId(messageId: string): string {
  return `${messageId}:unsend`;
}

/** External id of a message that could not be decrypted: `<id>:unreadable`. */
export function unreadableExternalId(messageId: string): string {
  return `${messageId}:unreadable`;
}

/** The SHA-256 of the external id, as 64 hex characters. */
export function mediaFileName(externalId: string): string {
  return createHash("sha256").update(externalId, "utf8").digest("hex");
}

/** `YYYY/MM/DD/<name>`, with the UTC day the message arrived at brokk-line. */
export function mediaRefFor(externalId: string, arrivedAt: Date): string {
  const day = arrivedAt.toISOString().slice(0, 10).replaceAll("-", "/");
  return `${day}/${mediaFileName(externalId)}`;
}

export function isMediaRef(value: unknown): value is string {
  return typeof value === "string" && MEDIA_REF_PATTERN.test(value);
}
