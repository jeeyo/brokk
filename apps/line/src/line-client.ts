// What brokk-line needs from LINE, as an interface. linejs.ts implements it
// with LINEJS; test-support.ts implements it with a scripted stand-in, so
// every test runs without LINE.

import type { IntegrationEvent, LineMention } from "@brokk/integration-api";

/**
 * An event as the mapping makes it: everything but the account, which the
 * account's writer adds (Phase 11 step 4).
 */
export type LineEvent = Omit<IntegrationEvent, "account">;

/** A LINE message as LINEJS gives it (after decryption, if any). */
export interface RawMessage {
  id: string;
  from: string;
  to: string;
  /** "USER", "ROOM", "GROUP" (or their numbers 0, 1, 2); others are not read. */
  toType: string | number;
  contentType?: string | number;
  text?: string | null;
  location?: { title?: string | null; address?: string | null } | null;
  contentMetadata?: Record<string, string> | null;
  createdTime?: bigint | number | string | null;
  updatedTime?: bigint | number | string | null;
}

/** One operation of LINE's talk stream. */
export interface RawOperation {
  revision?: bigint | number | string | null;
  createdTime?: bigint | number | string | null;
  type: string | number;
  param1?: string | null;
  param2?: string | null;
  param3?: string | null;
  message?: RawMessage | null;
}

/** A mention in a message: one account, or everyone in the chat. */
export type Mention = { all: true } | { all: false; mid: string };

/** A decrypted message with the account-aware parts LINEJS computes. */
export interface LineMessage {
  raw: RawMessage;
  /** LINEJS's isMyMessage: sent by the account, from any device. */
  isMine: boolean;
  /** The message's mentions; empty when it has none or is not text. */
  mentions: readonly Mention[];
  /** The full file (not the preview), for images. */
  getData(): Promise<Blob>;
}

/** LINEJS's sync position: revision numbers and OpenChat's sync token only. */
export interface SyncData {
  talk: {
    revision: bigint;
    globalRev: bigint;
    individualRev: bigint;
  };
  square?: string;
}

export interface SyncOnce {
  operations: RawOperation[];
  caughtUp: boolean;
  fullSync: boolean;
}

/** A chat's last delivered message, for recovery by history. */
export interface MessageBox {
  chatId: string;
  lastMessageId: string;
  /** LINEJS's own id value, passed back unchanged to previousMessages. */
  cursor: unknown;
}

/** A logged-in LINE session, guarded: its one write is sendText. */
export interface LineSession {
  /** The account's own id; null if LINEJS did not report it. */
  readonly ownMid: string | null;
  /** Talk operations. The iterator ends or throws when LINEJS's stream does; aborting the signal ends it. */
  operations(signal: AbortSignal): AsyncIterable<RawOperation>;
  /**
   * Check-in mode: one plain sync request from the current sync position
   * (no push connection). Moves the position and reports it to onSyncData.
   * `caughtUp` when LINE had nothing more (an empty answer, or none within
   * `timeoutMs`); `fullSync` when LINE skipped ahead instead of sending
   * operations, so what was missed must be read from chat history.
   */
  syncOnce(timeoutMs: number): Promise<SyncOnce>;
  /** Decrypts an operation's message. Throws when it cannot. The message's write methods are refused. */
  decrypt(raw: RawMessage): Promise<LineMessage>;
  getSyncData(): SyncData;
  setSyncData(data: SyncData): void;
  /** Called with a copy each time LINEJS moves its sync position. */
  onSyncData(fn: (data: SyncData) => void): void;
  /** Called with only the type of each LINEJS log entry, never its data. */
  onLogType(fn: (type: string) => void): void;
  /** A group's or room's name; null if unknown. */
  chatName(chatId: string): Promise<string | null>;
  /** A person's display name; null if unknown. */
  contactName(mid: string): Promise<string | null>;
  messageBoxes(): Promise<MessageBox[]>;
  /** The chat's latest messages as LINE sends them (not yet decrypted). */
  previousMessages(box: MessageBox, count: number): Promise<RawMessage[]>;
  /**
   * Sends one text message, encrypted. Only when the chat takes no encrypted
   * messages and `allowPlain` is true is it sent again as plain text. Throws
   * SendError.
   */
  sendText(
    chatId: string,
    text: string,
    allowPlain: boolean,
    mentions: readonly LineMention[],
  ): Promise<Sent>;
  /** Stops the push connection. */
  close(): void;
}

/** A message LINE took. */
export interface Sent {
  messageId: string;
  encrypted: boolean;
}

/**
 * A message that was not confirmed as sent. `sent` is "no" when LINE cannot
 * have it but may take it later (LINE was not reached), "refused" when LINE
 * or the chat does not take it, "plain_only" when the chat takes no encrypted
 * messages and plain text was not allowed, else "unknown".
 */
export class SendError extends Error {
  override readonly name = "SendError";
  constructor(
    readonly sent: "no" | "refused" | "plain_only" | "unknown",
    /** A text-free name of the underlying error, for `error.type`. */
    readonly causeType: string,
  ) {
    super(sent);
  }
}

export interface LoginHooks {
  /** Called with each new login token, including rotations after login. */
  onAuthToken(token: string): void;
  /** Called for each call the read-only guard refused. */
  onBlockedWrite(method: string): void;
}

export interface QrHooks extends LoginHooks {
  onQrUrl(url: string): void;
  onPin(pin: string): void;
}

/** Why a login failed. */
export type LoginFailure =
  /** LINE refused the token or the login. Do not retry by itself. */
  | "refused"
  /** No answer from LINE: retry later. */
  | "network"
  /** The QR code was not scanned in time. */
  | "qr_expired"
  | "internal";

export class LoginError extends Error {
  override readonly name = "LoginError";
  constructor(
    readonly failure: LoginFailure,
    /** A text-free name of the underlying error, for `error.type`. */
    readonly causeType: string,
  ) {
    super(failure);
  }
}

export interface LineConnector {
  /** Logs in with a saved token. Throws LoginError. */
  loginWithToken(token: string, hooks: LoginHooks): Promise<LineSession>;
  /** QR login. Throws LoginError. An aborted signal makes it fail with "internal" and drop the session. */
  loginWithQr(hooks: QrHooks, signal: AbortSignal): Promise<LineSession>;
}

/** The chat kind for an operation's chat id or toType; null for OpenChat and others. */
export function midKind(
  toType: string | number | null | undefined,
): "USER" | "ROOM" | "GROUP" | null {
  switch (toType) {
    case "USER":
    case 0:
      return "USER";
    case "ROOM":
    case 1:
      return "ROOM";
    case "GROUP":
    case 2:
      return "GROUP";
    default:
      return null;
  }
}

/** The kind from a LINE id's first letter: u user, r room, c group. */
export function kindOfMid(mid: string): "USER" | "ROOM" | "GROUP" | null {
  switch (mid[0]) {
    case "u":
      return "USER";
    case "r":
      return "ROOM";
    case "c":
      return "GROUP";
    default:
      return null;
  }
}

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return 0n;
}

/** A clean copy of LINEJS's sync position (it may hold numbers or bigints). */
export function normalizeSyncData(value: unknown): SyncData {
  const v = (value ?? {}) as {
    talk?: Record<string, unknown>;
    square?: unknown;
  };
  const talk = v.talk ?? {};
  const out: SyncData = {
    talk: {
      revision: toBigInt(talk.revision),
      globalRev: toBigInt(talk.globalRev),
      individualRev: toBigInt(talk.individualRev),
    },
  };
  if (typeof v.square === "string") out.square = v.square;
  return out;
}

/** JSON for sync.json: numbers as decimal strings. */
export function serializeSyncData(data: SyncData): string {
  return JSON.stringify({
    talk: {
      revision: data.talk.revision.toString(),
      globalRev: data.talk.globalRev.toString(),
      individualRev: data.talk.individualRev.toString(),
    },
    ...(data.square !== undefined ? { square: data.square } : {}),
  });
}

/** An operation's revision, or null when it has none. */
export function operationRevision(op: RawOperation): bigint | null {
  const r = op.revision;
  if (r === null || r === undefined) return null;
  return toBigInt(r);
}

/** LINE's int64 times (ms) as a Date; null when missing or not a number. */
export function timeOf(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(typeof value === "bigint" ? value.toString() : value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n);
}
