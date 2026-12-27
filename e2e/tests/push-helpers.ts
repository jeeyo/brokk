// Push helpers shared by push.spec.ts and the journey tests: a fake push
// subscription (an init script replaces PushManager, see push.spec.ts), the
// push fake's log, and turning notifications on in the Alerts page.

import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { pushFakeUrl } from "../env.ts";
import { api } from "./phase3.ts";

export interface FakeSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushRecord {
  id: string;
  ttl: number | string | null;
  urgency: string | null;
  topic: string | null;
  contentEncoding: string | null;
  vapid: boolean;
  bodyBytes: number;
}

export interface SubscriptionRow {
  id: string;
  label: string | null;
  failing: boolean;
}

export const SWITCH = "Notifications on this device";

/** A subscription to the push fake, with a fresh P-256 key pair. */
export function fakeSubscription(): FakeSubscription & { pushId: string } {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const pushId = randomUUID();
  return {
    pushId,
    endpoint: `https://push.example.test/push/${pushId}`,
    p256dh: ecdh.getPublicKey().toString("base64url"),
    auth: randomBytes(16).toString("base64url"),
  };
}

/**
 * Runs in the page before its scripts: the Push API answers with `sub`. The
 * subscription is remembered in localStorage (this test origin only), so it
 * survives a reload as a real one would.
 */
export function installFakePush(sub: FakeSubscription): void {
  const KEY = "e2e.fakePushSubscription";
  const make = (serverKey: number[]) => ({
    endpoint: sub.endpoint,
    expirationTime: null,
    options: {
      userVisibleOnly: true,
      applicationServerKey: new Uint8Array(serverKey).buffer,
    },
    toJSON: () => ({
      endpoint: sub.endpoint,
      expirationTime: null,
      keys: { p256dh: sub.p256dh, auth: sub.auth },
    }),
    getKey: () => null,
    unsubscribe: async () => {
      localStorage.removeItem(KEY);
      return true;
    },
  });
  PushManager.prototype.subscribe = async function (options) {
    const raw = options?.applicationServerKey;
    const bytes =
      raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : new Uint8Array();
    const serverKey = Array.from(bytes);
    localStorage.setItem(KEY, JSON.stringify(serverKey));
    return make(serverKey) as unknown as PushSubscription;
  };
  PushManager.prototype.getSubscription = async function () {
    const saved = localStorage.getItem(KEY);
    return saved
      ? (make(JSON.parse(saved) as number[]) as unknown as PushSubscription)
      : null;
  };
}

/** Notifications blocked in this browser. */
export function blockNotifications(): void {
  Object.defineProperty(Notification, "permission", {
    get: () => "denied",
  });
  Notification.requestPermission = async () => "denied";
}

export async function pushLog(
  request: APIRequestContext,
): Promise<PushRecord[]> {
  const res = await request.get(`${pushFakeUrl}/fake/log`);
  expect(res.status(), "push fake log").toBe(200);
  const body = (await res.json()) as unknown;
  if (Array.isArray(body)) return body as PushRecord[];
  const b = body as { requests?: PushRecord[]; log?: PushRecord[] };
  return b.requests ?? b.log ?? [];
}

/** Every subscription removed and the push fake emptied. */
export async function resetPush(page: Page, request: APIRequestContext) {
  for (const s of await api<SubscriptionRow[]>(
    page,
    "GET",
    "/api/push/subscriptions",
  ))
    await api(page, "DELETE", `/api/push/subscriptions/${s.id}`);
  const res = await request.post(`${pushFakeUrl}/fake/reset`, { data: {} });
  expect(res.status(), "push fake reset").toBeLessThan(300);
}

export async function turnOn(page: Page, label: string) {
  const setup = page.getByTestId("push-setup");
  await expect(setup.getByRole("switch", { name: SWITCH })).not.toBeChecked();
  await setup.getByLabel("Name for this device (optional)").fill(label);
  await setup.getByRole("switch", { name: SWITCH }).click();
  await expect(setup.getByRole("switch", { name: SWITCH })).toBeChecked();
  await expect(setup.getByTestId("push-this-device")).toContainText(
    `On, as ${label}`,
  );
}
