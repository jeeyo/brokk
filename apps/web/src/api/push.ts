// Web Push calls (Phase 6): the server's public key, this owner's
// subscriptions, and a test push. A subscription's endpoint is sent once,
// when it is registered, and never comes back from the server.
//
// Also the browser side: registering the service worker, and subscribing or
// unsubscribing this browser with the Push API.

import { ApiError, UnauthorizedError } from "./client";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** One entry of GET /api/push/subscriptions. */
export interface PushSubscriptionSummary {
  id: string;
  label: string | null;
  createdAt: string;
  lastSuccessAt: string | null;
  failing: boolean;
}

/** The body of POST /api/push/subscriptions. */
export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  label?: string;
}

export interface PushTestResult {
  sent: number;
  gone: number;
  failed: number;
}

export interface PushApi {
  /** The VAPID public key, or null when push is off on the server (404). */
  key(): Promise<string | null>;
  subscriptions(): Promise<PushSubscriptionSummary[]>;
  subscribe(input: PushSubscriptionInput): Promise<{ id: string }>;
  remove(id: string): Promise<void>;
  test(): Promise<PushTestResult>;
}

export const LABEL_MAX = 60;

export function createPushApi(
  fetchFn: Fetch = (i, init) => fetch(i, init),
): PushApi {
  async function call<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const init: RequestInit = {
      method,
      credentials: "same-origin",
      headers,
      cache: "no-store",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await fetchFn(path, init);
    if (res.status === 401) throw new UnauthorizedError();
    if (!res.ok) {
      let code: string | undefined;
      let field: string | undefined;
      try {
        const err = (await res.json()) as { error?: unknown; field?: unknown };
        if (typeof err.error === "string") code = err.error;
        if (typeof err.field === "string") field = err.field;
      } catch {
        // No JSON body.
      }
      throw new ApiError(res.status, code, field);
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }
  const id = (v: string) => encodeURIComponent(v);
  return {
    async key() {
      try {
        const { publicKey } = await call<{ publicKey: string }>(
          "GET",
          "/api/push/key",
        );
        return publicKey;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    subscriptions: () => call("GET", "/api/push/subscriptions"),
    subscribe: (input) => call("POST", "/api/push/subscriptions", input),
    remove: (s) => call("DELETE", `/api/push/subscriptions/${id(s)}`),
    // An empty body, as the route expects (no Content-Type).
    test: () => call("POST", "/api/push/test"),
  };
}

export const pushApi = createPushApi();

/** The Push API's key form: URL-safe base64 to bytes. */
export function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** The registration body from a browser subscription, or null if unusable. */
export function subscriptionInput(
  json: PushSubscriptionJSON,
  label?: string,
): PushSubscriptionInput | null {
  const { endpoint, keys } = json;
  const p256dh = keys?.["p256dh"];
  const auth = keys?.["auth"];
  if (!endpoint || !p256dh || !auth) return null;
  const l = label?.trim().slice(0, LABEL_MAX);
  return { endpoint, keys: { p256dh, auth }, ...(l ? { label: l } : {}) };
}

/** Whether this browser can receive pushes at all. */
export function pushSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    typeof window !== "undefined" &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export const SERVICE_WORKER_URL = "/sw.js";

/**
 * Registers brokk's service worker (scope "/"). Called once the owner is
 * logged in; registering again returns the same registration.
 */
export async function registerServiceWorker(): Promise<
  ServiceWorkerRegistration | undefined
> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator))
    return undefined;
  try {
    return await navigator.serviceWorker.register(SERVICE_WORKER_URL, {
      scope: "/",
    });
  } catch {
    // No service worker (an insecure origin, or the browser refused): the
    // web UI works the same; only pushes are missing.
    return undefined;
  }
}

/** This browser's push subscription, if it has one. */
export async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await registerServiceWorker();
  if (!reg) return null;
  await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

/** Where this browser's subscription id is remembered (no chat text). */
const ID_KEY = "brokk.push.subscriptionId";

export function rememberedId(): string | null {
  try {
    return window.localStorage.getItem(ID_KEY);
  } catch {
    return null;
  }
}

export function rememberId(value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(ID_KEY);
    else window.localStorage.setItem(ID_KEY, value);
  } catch {
    // Storage off: the device list still works, without "this device".
  }
}
