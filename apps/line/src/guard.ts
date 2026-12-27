// The write guard. brokk never marks a LINE message as read and never changes
// the account, a contact, a group or a setting. Its one write is a text
// message the owner approved: textSender() below keeps a private way to
// LINEJS's send, taken before the guard replaces it, that can do nothing else.
// LINEJS's send and read-mark functions are methods on objects, not imports,
// so a build-time check alone cannot stop a call. After login, and before
// listening, every method on LINEJS's service objects whose name starts with
// a write verb is replaced with one that refuses and counts the attempt, as
// the C1 program does (phase0/c1-linejs/src/common.ts). Each message object's
// own write methods are replaced too.
//
// This is the only file under apps/line/src allowed to name those methods;
// source.test.ts checks every other file.

import type { LineMention } from "@brokk/integration-api";
import { errorType } from "@brokk/telemetry";
import { SendError, type Sent } from "./line-client.js";

/** LINEJS's service objects on its base client that the guard covers. */
export const GUARDED_SERVICES = [
  "talk",
  "square",
  "relation",
  "channel",
  "liff",
  "call",
  "livetalk",
  "moa",
  // Not in the addendum's list; added so that logging out, uploading and
  // account changes made through these two are refused as well. Login and
  // token refresh keep working: the guard runs after login, and
  // tryRefreshToken, refresh and the download methods stay open.
  "auth",
  "obs",
] as const;

/**
 * Names that start with a write verb. The C1 program's list, plus verbs C1
 * left open that also act on LINE: logout, upload, notify, report (except
 * the push receipt and token refresh reports LINE's own client sends),
 * resend, confirm, connect and disconnect, consent, requests to speak or
 * listen, call set-up (acquire, except the encrypted access token), token
 * issuing, phone verification and OpenChat repairs.
 * `sendChatChecked` is LINE's read mark; `markAsRead`, `markChatsAsRead`
 * and `markThreadsAsRead` are OpenChat's.
 */
export const WRITE_METHOD =
  /^(send|react|cancelReaction|unsend|markAsRead|markChatsAsRead|markThreadsAsRead|announce|update|invite|kick|delete|remove|leave|accept|reject|create|block|unblock|follow|unfollow|bulkFollow|reportAbuse|reportSquare|reportProfile|join|add|set|tryFriendRequest|destroy|hide|unhide|approve|forceEnd|issueChannelToken|startPhotobooth|usePhotoboothTicket|clear|cancel|reissue|registerUserid|syncContacts|generateUserTicket|logout|upload|notify|report(?!PushRecvReports$|RefreshedAccessToken$)|resend|confirm|connect|disconnect|tryConsent|requestTo|acquire(?!EncryptedAccessToken$)|issue|verifyPhoneNumber|startUpdateVerification|finishUpdateVerification|changeVerificationMethod|manualRepair|syncSquareMembers|refreshSubscriptions|wakeUp)/;

/**
 * Methods login, key exchange, decryption and the chat and contact lookups
 * need. None matches WRITE_METHOD; guard.test.ts checks that each stays open.
 */
export const KEPT_OPEN = [
  "registerE2EEPublicKey",
  "registerE2EEGroupKey",
  "negotiateE2EEPublicKey",
  "noop",
  "sync",
  "fetchOperations",
  "getMessageBoxes",
  "getPreviousMessagesV2WithRequest",
  "reportPushRecvReports",
  "acquireEncryptedAccessToken",
  "getChats",
  "getContact",
  "getProfile",
  "tryRefreshToken",
  "refresh",
  "downloadMessageData",
  "downloadMediaByE2EE",
] as const;

/** A message object's own write methods: read is the read mark. */
export const MESSAGE_WRITE_METHODS = [
  "read",
  "reply",
  "send",
  "react",
  "announce",
  "unsend",
] as const;

/** Thrown by every refused call. Its name is the `error.type` logged. */
export class WriteBlockedError extends Error {
  override readonly name = "WriteBlockedError";
  constructor(readonly method: string) {
    super("write blocked");
  }
}

/** Told about each refused call: `method` is `<service>.<name>`. */
export type BlockedHandler = (method: string) => void;

/** Every method name on the object and its prototypes, except `constructor`. */
export function methodNames(target: object): string[] {
  const names = new Set<string>();
  for (
    let p: object | null = target;
    p && p !== Object.prototype;
    p = Object.getPrototypeOf(p) as object | null
  ) {
    for (const n of Object.getOwnPropertyNames(p)) {
      if (n === "constructor") continue;
      const d = Object.getOwnPropertyDescriptor(p, n);
      if (d && typeof d.value === "function") names.add(n);
    }
  }
  return [...names];
}

function refuse(
  target: object,
  name: string,
  label: string,
  onBlocked: BlockedHandler,
): void {
  Object.defineProperty(target, name, {
    configurable: false,
    writable: false,
    enumerable: false,
    value: () => {
      onBlocked(label);
      throw new WriteBlockedError(label);
    },
  });
}

/** Replaces the write methods of one service object. Returns their names. */
export function guardService(
  service: object,
  serviceName: string,
  onBlocked: BlockedHandler,
): string[] {
  const guarded: string[] = [];
  for (const name of methodNames(service)) {
    if (!WRITE_METHOD.test(name)) continue;
    refuse(service, name, `${serviceName}.${name}`, onBlocked);
    guarded.push(name);
  }
  return guarded;
}

export type TextSender = (
  chatId: string,
  text: string,
  allowPlain: boolean,
  mentions: readonly LineMention[],
) => Promise<Sent>;

/** LINE's form of the mentions, as message metadata. */
function mentionData(mentions: readonly LineMention[]): Record<string, string> {
  if (mentions.length === 0) return {};
  const MENTIONEES = mentions.map((m) => ({
    S: String(m.start),
    E: String(m.end),
    M: m.userId,
  }));
  return { MENTION: JSON.stringify({ MENTIONEES }) };
}

/** A person, group or room; never OpenChat. */
const SENDABLE_MID = /^[ucr][0-9a-f]{32}$/;

/** The code LINE answered with, when it did answer: it did not do the request. */
function lineCode(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const code = (err as { data?: { code?: unknown } }).data?.code;
  if (typeof code === "number") return String(code);
  return typeof code === "string" ? code : undefined;
}

/**
 * What failed, for the log: LINE's method and code, as in
 * `getLastE2EEGroupSharedKey.NOT_FOUND`. Never LINEJS's whole error text,
 * which holds LINE's answer.
 */
function cause(err: unknown): string {
  const code = lineCode(err);
  const method =
    err instanceof Error
      ? /^Request internal failed, (\w{1,40})\(/.exec(err.message)?.[1]
      : undefined;
  return [method, code && /^\w{1,30}$/.test(code) ? code : errorType(err)]
    .filter(Boolean)
    .join(".")
    .slice(0, 56);
}

interface E2eeKey {
  keyId: number;
  privKey: string;
  pubKey: string;
}

/** The parts of LINEJS's base client that sending uses. */
interface SendBase {
  profile?: { mid: string };
  storage: { get(key: string): Promise<unknown> };
  talk: {
    sendMessage(o: unknown): Promise<{ id?: unknown }>;
    getLastE2EEGroupSharedKey(o: unknown): Promise<unknown>;
  };
  e2ee: {
    encryptE2EEMessage(to: string, text: string): Promise<unknown>;
    getE2EESelfKeyData(mid: string): Promise<E2eeKey>;
    unwrapE2EEGroupSharedKey(
      mid: string,
      key: unknown,
    ): Promise<Omit<E2eeKey, "pubKey">>;
    generateSharedSecret(privateKey: Buffer, publicKey: Buffer): Uint8Array;
    encryptE2EEMessageByData(
      senderKeyId: number,
      receiverKeyId: number,
      keyData: Buffer,
      specVersion: number,
      data: Record<string, string>,
      to: string,
      from: string,
      contentType: number,
    ): unknown;
  };
}

/** LINE's content type of a text message. */
const TEXT = 0;

/**
 * Encrypts for a group with the key kept from reading it, or else the one
 * LINE has. LINEJS's own encryptE2EEMessage always asks LINE, and registers
 * a new key for the whole group when LINE has none: a write nobody approved.
 */
async function encryptForGroup(
  base: SendBase,
  chatId: string,
  data: Record<string, string>,
): Promise<unknown> {
  const { e2ee, storage, talk } = base;
  const from = base.profile?.mid;
  if (!from) throw new Error("no profile");
  const self = await e2ee.getE2EESelfKeyData(from);
  // The latest key LINEJS unwrapped for this chat.
  const kept = await storage.get(`e2eeGroupKeys:${chatId}`);
  const group =
    typeof kept === "string"
      ? (JSON.parse(kept) as Omit<E2eeKey, "pubKey">)
      : await e2ee.unwrapE2EEGroupSharedKey(
          chatId,
          await talk.getLastE2EEGroupSharedKey({
            keyVersion: 2,
            chatMid: chatId,
          }),
        );
  const secret = e2ee.generateSharedSecret(
    Buffer.from(group.privKey, "base64"),
    Buffer.from(self.pubKey, "base64"),
  );
  return e2ee.encryptE2EEMessageByData(
    self.keyId,
    group.keyId,
    Buffer.from(secret),
    2,
    data,
    chatId,
    from,
    TEXT,
  );
}

/**
 * Whether the chat takes no encrypted messages: LINE asks for plain text, the
 * person has no Letter Sealing, or the group has no key to encrypt with.
 */
function takesOnlyPlain(err: unknown): boolean {
  return (
    lineCode(err) === "E2EE_RETRY_PLAIN" ||
    (err as { type?: unknown } | null)?.type === "Not support E2EE" ||
    cause(err) === "getLastE2EEGroupSharedKey.NOT_FOUND"
  );
}

/**
 * The one way to send. Call before installGuard, which replaces the method
 * it keeps.
 *
 * The text is encrypted first and handed over as chunks: given plain text,
 * LINEJS calls its own send again, which the guard refuses, and may repeat a
 * refused message. Plain text goes out only with `allowPlain`, and only after
 * the chat was found to take nothing else; `e2ee: false` keeps LINEJS from
 * sending that again.
 */
export function textSender(client: object): TextSender {
  const base = client as SendBase;
  const { talk, e2ee } = base;
  const send = talk.sendMessage;

  const request = async (step: string, message: object): Promise<string> => {
    let sent: { id?: unknown };
    try {
      sent = await send.call(talk, message);
    } catch (err) {
      throw new SendError(
        takesOnlyPlain(err)
          ? "plain_only"
          : lineCode(err) !== undefined
            ? "refused"
            : "unknown",
        `${step}.${cause(err)}`,
      );
    }
    const id = sent?.id;
    if ((typeof id !== "string" && typeof id !== "bigint") || !id)
      throw new SendError("unknown", "NoMessageId");
    return String(id);
  };

  const encrypted = async (
    chatId: string,
    text: string,
    mention: Record<string, string>,
  ): Promise<string> => {
    let chunks: unknown;
    try {
      chunks = chatId.startsWith("u")
        ? await e2ee.encryptE2EEMessage(chatId, text)
        : await encryptForGroup(base, chatId, { text, ...mention });
    } catch (err) {
      throw new SendError(
        takesOnlyPlain(err)
          ? "plain_only"
          : lineCode(err) !== undefined
            ? "refused"
            : "no",
        `encrypt.${cause(err)}`,
      );
    }
    return request("send", {
      to: chatId,
      contentType: "NONE",
      contentMetadata: { e2eeVersion: "2", contentType: "0", e2eeMark: "2" },
      e2ee: true,
      chunks,
    });
  };

  return async (chatId, text, allowPlain, mentions) => {
    if (!SENDABLE_MID.test(chatId)) throw new SendError("refused", "BadChat");
    // Only a group has someone to mention.
    const mention = chatId.startsWith("u") ? {} : mentionData(mentions);
    try {
      return {
        messageId: await encrypted(chatId, text, mention),
        encrypted: true,
      };
    } catch (err) {
      if (!allowPlain || !(err instanceof SendError)) throw err;
      if (err.sent !== "plain_only") throw err;
    }
    const messageId = await request("sendPlain", {
      to: chatId,
      contentType: "NONE",
      text,
      contentMetadata: mention,
      e2ee: false,
    });
    return { messageId, encrypted: false };
  };
}

/**
 * Refuses every write on a logged-in LINEJS base client. Run after login (the login
 * itself registers keys) and before listening. Returns how many methods were
 * replaced.
 */
export function installGuard(base: object, onBlocked: BlockedHandler): number {
  const services = base as Record<string, unknown>;
  let count = 0;
  for (const name of GUARDED_SERVICES) {
    const service = services[name];
    if (service && typeof service === "object") {
      count += guardService(service, name, onBlocked).length;
    }
  }
  return count;
}

/** Replaces a message object's read, reply, send, react, announce and unsend. */
export function guardMessage(message: object, onBlocked: BlockedHandler): void {
  for (const name of MESSAGE_WRITE_METHODS) {
    refuse(message, name, `TalkMessage.${name}`, onBlocked);
  }
}

/**
 * Names the source check looks for: every write method on LINEJS's service
 * classes (from a base client built offline) and the message methods.
 */
export function writeMethodNames(base: object): Set<string> {
  const services = base as Record<string, unknown>;
  const names = new Set<string>(MESSAGE_WRITE_METHODS);
  for (const name of GUARDED_SERVICES) {
    const service = services[name];
    if (!service || typeof service !== "object") continue;
    for (const m of methodNames(service)) {
      if (WRITE_METHOD.test(m)) names.add(m);
    }
  }
  return names;
}
