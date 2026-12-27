// A scripted stand-in for LINEJS, so every test runs without LINE. Not part
// of the build.

import type { LineMention } from "@brokk/integration-api";
import {
  LoginError,
  SendError,
  normalizeSyncData,
  type LineConnector,
  type LineMessage,
  type LineSession,
  type LoginHooks,
  type MessageBox,
  type QrHooks,
  type RawMessage,
  type RawOperation,
  type Sent,
  type SyncData,
  type SyncOnce,
} from "./line-client.js";

export const OWN_MID = `u${"0".repeat(31)}1`;
export const FRIEND_MID = `u${"0".repeat(31)}2`;
export const OTHER_MID = `u${"0".repeat(31)}3`;
export const GROUP_MID = `c${"0".repeat(31)}4`;
export const ROOM_MID = `r${"0".repeat(31)}5`;
export const TEST_TOKEN = "ab".repeat(32);

/** Marks a raw message the stand-in refuses to decrypt. */
export const UNDECRYPTABLE = "x-undecryptable";

export class ScriptedSession implements LineSession {
  readonly ownMid: string | null = OWN_MID;
  readonly #ops: RawOperation[] = [];
  #ended: "no" | "end" | Error = "no";
  #wake: (() => void) | undefined;
  #sync: SyncData = normalizeSyncData({});
  readonly #syncFns: ((d: SyncData) => void)[] = [];
  readonly #logFns: ((t: string) => void)[] = [];
  readonly chats = new Map<string, string>();
  readonly contacts = new Map<string, string>();
  readonly images = new Map<string, Uint8Array<ArrayBuffer>>();
  /** How many times getData fails before succeeding, per message id. */
  readonly imageFailures = new Map<string, number>();
  boxes: MessageBox[] = [];
  history = new Map<string, RawMessage[]>();
  closed = false;
  lookups = 0;

  push(...ops: RawOperation[]): void {
    this.#ops.push(...ops);
    this.#wake?.();
  }

  /** The stream ends (LINEJS closed it). */
  end(): void {
    this.#ended = "end";
    this.#wake?.();
  }

  /** The stream fails (LINEJS errored it). */
  fail(err: Error = new Error("stream failure")): void {
    this.#ended = err;
    this.#wake?.();
  }

  emitSync(data: SyncData): void {
    this.#sync = data;
    for (const fn of this.#syncFns) fn(data);
  }

  emitLog(type: string): void {
    for (const fn of this.#logFns) fn(type);
  }

  async *operations(signal: AbortSignal): AsyncIterable<RawOperation> {
    const onAbort = () => this.#wake?.();
    signal.addEventListener("abort", onAbort);
    try {
      for (;;) {
        if (signal.aborted) return;
        const op = this.#ops.shift();
        if (op) {
          yield op;
          continue;
        }
        if (this.#ended === "end") return;
        if (this.#ended instanceof Error) throw this.#ended;
        await new Promise<void>((r) => {
          this.#wake = r;
        });
        this.#wake = undefined;
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  /** Check-in mode: what the next syncOnce answers (default: the pushed operations, then caught up). */
  syncAnswers: (SyncOnce | Error)[] = [];
  syncCalls = 0;

  async syncOnce(): Promise<SyncOnce> {
    this.syncCalls++;
    const next = this.syncAnswers.shift();
    if (next instanceof Error) throw next;
    if (next) return next;
    const operations = this.#ops.splice(0, 100);
    return { operations, caughtUp: operations.length === 0, fullSync: false };
  }

  async decrypt(raw: RawMessage): Promise<LineMessage> {
    if (raw.contentMetadata?.[UNDECRYPTABLE]) {
      throw new Error("cannot decrypt");
    }
    const mention = raw.contentMetadata?.MENTION;
    const mentions = mention
      ? ((
          JSON.parse(mention) as { MENTIONEES?: { M?: string; A?: string }[] }
        ).MENTIONEES?.map((m) =>
          m.A
            ? { all: true as const }
            : { all: false as const, mid: m.M ?? "" },
        ) ?? [])
      : [];
    return {
      raw,
      isMine: raw.from === this.ownMid,
      mentions,
      getData: async () => {
        const left = this.imageFailures.get(raw.id) ?? 0;
        if (left > 0) {
          this.imageFailures.set(raw.id, left - 1);
          throw new Error("download failed");
        }
        const bytes = this.images.get(raw.id);
        if (!bytes) throw new Error("no image");
        return new Blob([new Uint8Array(bytes)]);
      },
    };
  }

  getSyncData(): SyncData {
    return this.#sync;
  }

  setSyncData(data: SyncData): void {
    this.#sync = data;
  }

  onSyncData(fn: (d: SyncData) => void): void {
    this.#syncFns.push(fn);
  }

  onLogType(fn: (t: string) => void): void {
    this.#logFns.push(fn);
  }

  async chatName(chatId: string): Promise<string | null> {
    this.lookups++;
    return this.chats.get(chatId) ?? null;
  }

  async contactName(mid: string): Promise<string | null> {
    this.lookups++;
    return this.contacts.get(mid) ?? null;
  }

  async messageBoxes(): Promise<MessageBox[]> {
    return this.boxes;
  }

  async previousMessages(box: MessageBox): Promise<RawMessage[]> {
    return this.history.get(box.chatId) ?? [];
  }

  sent: { chatId: string; text: string; mentions?: LineMention[] }[] = [];
  /** The chat takes no encrypted messages. */
  plainOnly = false;
  /** What the next sends do; default: sent. */
  sendAnswers: ("ok" | "no" | "refused" | "unknown" | Promise<void>)[] = [];

  async sendText(
    chatId: string,
    text: string,
    allowPlain: boolean,
    mentions: readonly LineMention[],
  ): Promise<Sent> {
    const next = this.sendAnswers.shift() ?? "ok";
    if (next === "no" || next === "refused") throw new SendError(next, "test");
    if (this.plainOnly && !allowPlain)
      throw new SendError("plain_only", "test");
    this.sent.push({
      chatId,
      text,
      ...(mentions.length > 0 ? { mentions: [...mentions] } : {}),
    });
    if (next === "unknown") throw new SendError("unknown", "test");
    if (next !== "ok") await next;
    return {
      messageId: `sent-${this.sent.length}`,
      encrypted: !this.plainOnly,
    };
  }

  close(): void {
    this.closed = true;
  }
}

/** A connector whose logins are decided by the test. */
export class ScriptedConnector implements LineConnector {
  readonly session = new ScriptedSession();
  tokenLogins: string[] = [];
  qrLogins = 0;
  /** What the next token login does. */
  tokenResult: "ok" | "refused" | "network" = "ok";
  #qr:
    | {
        hooks: QrHooks;
        resolve: (s: LineSession) => void;
        reject: (e: Error) => void;
      }
    | undefined;
  lastHooks: LoginHooks | undefined;

  async loginWithToken(token: string, hooks: LoginHooks): Promise<LineSession> {
    this.tokenLogins.push(token);
    this.lastHooks = hooks;
    if (this.tokenResult === "refused") {
      throw new LoginError("refused", "TalkServiceError");
    }
    if (this.tokenResult === "network") {
      throw new LoginError("network", "TypeError");
    }
    return this.session;
  }

  loginWithQr(hooks: QrHooks, signal: AbortSignal): Promise<LineSession> {
    this.qrLogins++;
    this.lastHooks = hooks;
    return new Promise((resolve, reject) => {
      this.#qr = { hooks, resolve, reject };
      signal.addEventListener("abort", () =>
        reject(new LoginError("internal", "Cancelled")),
      );
    });
  }

  /** LINE shows the QR address. */
  showQr(url: string): void {
    this.#qr?.hooks.onQrUrl(url);
  }

  showPin(pin: string): void {
    this.#qr?.hooks.onPin(pin);
  }

  /** The owner confirmed on the phone. */
  confirm(token: string): void {
    this.#qr?.hooks.onAuthToken(token);
    this.#qr?.resolve(this.session);
  }

  failQr(failure: "qr_expired" | "refused" | "network"): void {
    this.#qr?.reject(new LoginError(failure, "TimeoutError"));
  }
}

/** A raw text message. */
export function textMessage(
  id: string,
  over: Partial<RawMessage> = {},
): RawMessage {
  return {
    id,
    from: FRIEND_MID,
    to: OWN_MID,
    toType: "USER",
    contentType: "NONE",
    text: "hello",
    contentMetadata: {},
    createdTime: 1_763_366_400_000n,
    ...over,
  };
}

export function receive(
  message: RawMessage,
  revision: number,
  type: string | number = "RECEIVE_MESSAGE",
): RawOperation {
  return {
    revision: BigInt(revision),
    createdTime: 1_763_366_401_000n,
    type,
    message,
  };
}

export function sync(revision: number): SyncData {
  return {
    talk: {
      revision: BigInt(revision),
      globalRev: 1n,
      individualRev: 1n,
    },
  };
}

/** Lets pending promise callbacks run. */
export async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

/** A small PNG (1x1). */
export const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);
