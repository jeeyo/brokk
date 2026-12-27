// The LineConnector built on LINEJS 3.6.5. Everything that touches LINEJS's
// objects is in this file, so a scripted stand-in can replace it in tests.
//
// It does not call client.listen(). It runs the same talk loop LINEJS's
// listen() runs (dist/client/mod.mjs, Client.listen), so that brokk-line
// itself sees (a) the end or failure of the stream, which listen() only logs
// (finding L7), and (b) each message that fails to decrypt, which listen()
// skips (finding L6). OpenChat is never listened to (finding L13); the
// OpenChat events LINE's push connection delivers anyway are dropped
// unread.

import { Client, TalkMessage } from "@evex-dev/linejs";
import { BaseClient } from "@evex-dev/linejs/base";
import { FileStorage } from "@evex-dev/linejs/storage";
import { errorType } from "@brokk/telemetry";
import {
  guardMessage,
  installGuard,
  textSender,
  type TextSender,
} from "./guard.js";
import {
  LoginError,
  normalizeSyncData,
  type LineConnector,
  type LineMessage,
  type LineSession,
  type LoginFailure,
  type LoginHooks,
  type Mention,
  type MessageBox,
  type RawMessage,
  type RawOperation,
  type SyncData,
  type SyncOnce,
} from "./line-client.js";
import type { Device } from "./settings.js";

export interface LinejsOptions {
  device: Device;
  /** Undefined: LINEJS's built-in version for the device. */
  appVersion: string | undefined;
  /** LINEJS's FileStorage file: certificate, refresh token, E2EE keys. */
  storagePath: string;
}

/** Error codes that mean LINE could not be reached. */
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

function isNetworkError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const e = err as { code?: unknown; name?: unknown; cause?: unknown };
  if (typeof e.code === "string" && NETWORK_CODES.has(e.code)) return true;
  if (e.name === "AbortError") return true;
  // fetch() reports a failed connection as TypeError("fetch failed").
  if (e.name === "TypeError" && e.cause)
    return isNetworkError(e.cause, depth + 1);
  return isNetworkError(e.cause, depth + 1);
}

/**
 * The HTTP status of LINEJS's "Request internal failed: status=NNN ..."
 * error (LINE answered with something that is not Thrift), or undefined. The
 * message also holds LINE's headers and body, so only the number is kept.
 */
export function lineHttpStatus(err: unknown): number | undefined {
  if (!(err instanceof Error)) return undefined;
  const m = /^Request internal failed: status=(\d{3})\b/.exec(err.message);
  return m ? Number(m[1]) : undefined;
}

/**
 * The `error.type` logged for a failed login: the step that failed
 * (`qr`, the QR and PIN exchange; `token`, a saved token; `ready`, the first
 * request made with the new token) and the error's type, or `http_NNN` when
 * LINE answered with an HTTP error. Fixed text only.
 */
export function loginErrorType(
  err: unknown,
  step: "qr" | "token" | "ready",
): string {
  const status = lineHttpStatus(err);
  return `${step}.${status === undefined ? errorType(err) : `http_${status}`}`;
}

/**
 * Sorts a LINEJS login error. Only a network failure is retried; any answer
 * from LINE that is an error counts as refused, so a bad token is never
 * retried in a loop (LINEJS warns repeated logins can get an account banned).
 * Which errors LINE gives for a refused token is a C1 result; only this
 * function changes if they differ.
 */
export function classifyLoginError(err: unknown, qr: boolean): LoginFailure {
  if (isNetworkError(err)) return "network";
  // LINE answered, with something other than a Thrift reply.
  if (lineHttpStatus(err) !== undefined) return "refused";
  const name = (err as { name?: unknown } | null)?.name;
  if (qr && name === "TimeoutError") return "qr_expired";
  // LINEJS's InternalError carries LINE's error as its type and data.
  if (err instanceof Error && "type" in err && "data" in err) return "refused";
  return qr ? "internal" : "refused";
}

type Base = InstanceType<typeof BaseClient>;

function createBase(options: LinejsOptions): Base {
  return new BaseClient({
    device: options.device,
    ...(options.appVersion ? { version: options.appVersion } : {}),
    storage: new FileStorage(options.storagePath),
  } as ConstructorParameters<typeof BaseClient>[0]);
}

function mentionsOf(m: TalkMessage): Mention[] {
  try {
    return m
      .getMentions()
      .map((x) =>
        x.all ? { all: true as const } : { all: false as const, mid: x.mid },
      );
  } catch {
    // getMentions throws for anything but text.
    return [];
  }
}

/** Turns a LINEJS TalkMessage into brokk-line's LineMessage. Exported for tests on offline-built messages. */
export function fromTalkMessage(m: TalkMessage): LineMessage {
  return {
    raw: m.raw as unknown as RawMessage,
    isMine: m.isMyMessage,
    mentions: mentionsOf(m),
    getData: () => m.getData(),
  };
}

class LinejsSession implements LineSession {
  readonly ownMid: string | null;
  readonly #base: Base;
  readonly #client: Client;
  readonly #onBlocked: (method: string) => void;
  readonly sendText: TextSender;

  constructor(
    base: Base,
    onBlocked: (method: string) => void,
    sendText: TextSender,
  ) {
    this.sendText = sendText;
    this.#base = base;
    this.#client = new Client(base);
    this.#onBlocked = onBlocked;
    const profile = (base as unknown as { profile?: { mid?: string } }).profile;
    this.ownMid = typeof profile?.mid === "string" ? profile.mid : null;
    // OpenChat events arrive on the same push connection; drop them unread.
    const push = (
      base as unknown as { push: { sqStream: { enqueue: unknown } } }
    ).push;
    push.sqStream.enqueue = () => {};
  }

  async *operations(signal: AbortSignal): AsyncIterable<RawOperation> {
    const push = (
      this.#base as unknown as { push: { opStream: { close(): void } } }
    ).push;
    const stream = this.#base
      .createPolling()
      .listenTalkEvents() as unknown as ReadableStream<RawOperation>;
    const onAbort = () => push.opStream.close();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for await (const op of stream as unknown as AsyncIterable<RawOperation>) {
        yield op;
        if (signal.aborted) return;
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  async syncOnce(timeoutMs: number): Promise<SyncOnce> {
    const base = this.#base as unknown as {
      poll: { sync: { talk: Record<string, unknown> } };
      talk: {
        sync(o: Record<string, unknown>): Promise<{
          fullSyncResponse?: { nextRevision?: unknown };
          operationResponse?: {
            operations?: RawOperation[];
            globalEvents?: { lastRevision?: unknown };
            individualEvents?: { lastRevision?: unknown };
          };
        }>;
      };
      emit(event: string, data: unknown): void;
    };
    const talk = { ...base.poll.sync.talk };
    let res;
    try {
      // The same request LINEJS's own polling loop makes, once.
      res = await base.talk.sync({ ...talk, limit: 100, timeout: timeoutMs });
    } catch (err) {
      // Nothing came within the time: LINE has nothing more to send.
      const name = (err as { name?: unknown } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError")
        return { operations: [], caughtUp: true, fullSync: false };
      throw err;
    }
    const ops = res.operationResponse?.operations ?? [];
    const next = { ...talk };
    const fullSync = res.fullSyncResponse?.nextRevision !== undefined;
    if (fullSync) next["revision"] = res.fullSyncResponse?.nextRevision;
    const g = res.operationResponse?.globalEvents?.lastRevision;
    if (g !== undefined) next["globalRev"] = g;
    const i = res.operationResponse?.individualEvents?.lastRevision;
    if (i !== undefined) next["individualRev"] = i;
    for (const op of ops)
      if (op.revision !== undefined && op.revision !== null)
        next["revision"] = op.revision;
    base.poll.sync = { ...base.poll.sync, talk: next };
    base.emit("update:syncdata", base.poll.sync);
    return {
      operations: ops,
      caughtUp: ops.length === 0 && !fullSync,
      fullSync,
    };
  }

  async decrypt(raw: RawMessage): Promise<LineMessage> {
    const e2ee = (
      this.#base as unknown as {
        e2ee: { decryptE2EEMessage(m: unknown): Promise<unknown> };
      }
    ).e2ee;
    const decrypted = await e2ee.decryptE2EEMessage(raw);
    const m = new TalkMessage({
      raw: decrypted as never,
      client: this.#client,
    });
    guardMessage(m, this.#onBlocked);
    return fromTalkMessage(m);
  }

  getSyncData(): SyncData {
    return normalizeSyncData(
      (this.#base as unknown as { poll: { sync: unknown } }).poll.sync,
    );
  }

  setSyncData(data: SyncData): void {
    const poll = (this.#base as unknown as { poll: { sync: unknown } }).poll;
    poll.sync = {
      talk: { ...data.talk },
      ...(data.square !== undefined ? { square: data.square } : {}),
    };
  }

  onSyncData(fn: (data: SyncData) => void): void {
    this.#base.on(
      "update:syncdata" as never,
      ((data: unknown) => fn(normalizeSyncData(data))) as never,
    );
  }

  onLogType(fn: (type: string) => void): void {
    // Only the type: a log entry's data can hold message bodies.
    this.#base.on(
      "log" as never,
      ((entry: { type?: unknown }) => fn(String(entry?.type ?? ""))) as never,
    );
  }

  async chatName(chatId: string): Promise<string | null> {
    try {
      const talk = this.#base.talk as unknown as {
        getChats(o: unknown): Promise<{ chats?: { chatName?: string }[] }>;
      };
      const res = await talk.getChats({
        chatMids: [chatId],
        withMembers: false,
        withInvitees: false,
      });
      const name = res.chats?.[0]?.chatName;
      return typeof name === "string" && name ? name : null;
    } catch {
      return null;
    }
  }

  async contactName(mid: string): Promise<string | null> {
    try {
      const talk = this.#base.talk as unknown as {
        getContact(o: unknown): Promise<{ displayName?: string }>;
      };
      const contact = await talk.getContact({ mid });
      const name = contact?.displayName;
      return typeof name === "string" && name ? name : null;
    } catch {
      return null;
    }
  }

  async messageBoxes(): Promise<MessageBox[]> {
    const talk = this.#base.talk as unknown as {
      getMessageBoxes(o: unknown): Promise<{
        messageBoxes?: { id: string; lastDeliveredMessageId?: unknown }[];
      }>;
    };
    const res = await talk.getMessageBoxes({ messageBoxListRequest: {} });
    return (res.messageBoxes ?? []).map((b) => {
      const last = b.lastDeliveredMessageId as
        { messageId?: unknown } | undefined;
      return {
        chatId: b.id,
        lastMessageId: String(last?.messageId ?? ""),
        cursor: b.lastDeliveredMessageId,
      };
    });
  }

  async previousMessages(
    box: MessageBox,
    count: number,
  ): Promise<RawMessage[]> {
    const talk = this.#base.talk as unknown as {
      getPreviousMessagesV2WithRequest(o: unknown): Promise<unknown[]>;
    };
    const raws = await talk.getPreviousMessagesV2WithRequest({
      request: {
        messageBoxId: box.chatId,
        endMessageId: box.cursor,
        messagesCount: count,
      },
    });
    return raws as RawMessage[];
  }

  close(): void {
    try {
      const push = (
        this.#base as unknown as {
          push: {
            opStream: { close(): void };
            conns?: { close?(): void }[];
          };
        }
      ).push;
      push.opStream.close();
      for (const c of push.conns ?? []) c.close?.();
    } catch {
      // Already closed.
    }
  }
}

function finish(base: Base, hooks: LoginHooks): LineSession {
  // Before the guard, which replaces the method it keeps.
  const sendText = textSender(base);
  const count = installGuard(base, hooks.onBlockedWrite);
  if (count === 0) {
    // A LINEJS without the expected services: refuse to run unguarded.
    throw new LoginError("internal", "GuardNotInstalled");
  }
  return new LinejsSession(base, hooks.onBlockedWrite, sendText);
}

export function createLinejsConnector(options: LinejsOptions): LineConnector {
  return {
    async loginWithToken(token, hooks) {
      const base = createBase(options);
      // Attached before login: login can rotate the token.
      base.on(
        "update:authtoken" as never,
        ((t: unknown) => {
          if (typeof t === "string" && t) hooks.onAuthToken(t);
        }) as never,
      );
      try {
        (base as unknown as { authToken: string }).authToken = token;
        await base.loginProcess.ready();
      } catch (err) {
        throw new LoginError(
          classifyLoginError(err, false),
          loginErrorType(err, "token"),
        );
      }
      return finish(base, hooks);
    },

    async loginWithQr(hooks, signal) {
      const base = createBase(options);
      base.on(
        "update:authtoken" as never,
        ((t: unknown) => {
          if (!signal.aborted && typeof t === "string" && t)
            hooks.onAuthToken(t);
        }) as never,
      );
      base.on(
        "qrcall" as never,
        ((url: unknown) => {
          if (!signal.aborted && typeof url === "string") hooks.onQrUrl(url);
        }) as never,
      );
      base.on(
        "pincall" as never,
        ((pin: unknown) => {
          if (!signal.aborted && typeof pin === "string") hooks.onPin(pin);
        }) as never,
      );
      let step: "qr" | "ready" = "qr";
      try {
        await base.loginProcess.withQrCode({});
        step = "ready";
        await base.loginProcess.ready();
      } catch (err) {
        throw new LoginError(
          classifyLoginError(err, true),
          loginErrorType(err, step),
        );
      }
      if (signal.aborted) throw new LoginError("internal", "Cancelled");
      const session = finish(base, hooks);
      hooks.onAuthToken((base as unknown as { authToken: string }).authToken);
      return session;
    },
  };
}
