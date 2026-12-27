// Helpers for the push tests: a browser's subscription keys, decryption of
// an aes128gcm push body (RFC 8188 and 8291) with them, and push settings
// with fresh VAPID keys. Not imported by production code.

import {
  createDecipheriv,
  createECDH,
  createHmac,
  randomBytes,
} from "node:crypto";
import webpush from "web-push";
import type { PushConfig } from "../config.js";

const hmac = (key: Buffer, data: Buffer) =>
  createHmac("sha256", key).update(data).digest();

/** A browser's subscription keys: a P-256 pair and a 16-byte auth secret. */
export function testSubscriptionKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    auth,
    keys: {
      p256dh: ecdh.getPublicKey().toString("base64url"),
      auth: auth.toString("base64url"),
    },
  };
}

/** Decrypts an aes128gcm push body (RFC 8188 and 8291). */
export function decryptPush(
  body: Uint8Array,
  k: ReturnType<typeof testSubscriptionKeys>,
): string {
  const b = Buffer.from(body);
  const salt = b.subarray(0, 16);
  const idlen = b[20] as number;
  const asPublic = b.subarray(21, 21 + idlen);
  const ciphertext = b.subarray(21 + idlen);
  const secret = k.ecdh.computeSecret(asPublic);
  const uaPublic = k.ecdh.getPublicKey();
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0"),
    uaPublic,
    asPublic,
    Buffer.from([1]),
  ]);
  const ikm = hmac(hmac(k.auth, secret), keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(
    prk,
    Buffer.from("Content-Encoding: aes128gcm\0\x01"),
  ).subarray(0, 16);
  const nonce = hmac(
    prk,
    Buffer.from("Content-Encoding: nonce\0\x01"),
  ).subarray(0, 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  return plain.subarray(0, end).toString("utf8"); // drops the 0x02 delimiter
}

export function testPushConfig(): PushConfig {
  const vapid = webpush.generateVAPIDKeys();
  return {
    publicKey: vapid.publicKey,
    privateKey: vapid.privateKey,
    subject: "https://brokk.example.test",
    disconnectMinutes: 10,
    timeoutMs: 10_000,
    testTransportUrl: undefined,
  };
}
