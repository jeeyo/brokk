// Browser push subscriptions (Phase 6 addendum, "Subscriptions"). One row
// per endpoint; posting the same endpoint again updates its keys and label
// and answers the same id. The endpoint is never logged and never returned.

import { isIP } from "node:net";
import { now } from "../clock.js";
import { iso, isoOrNull, isUuid, type Q } from "../runs/sql.js";
import { ServiceError, type PushSubscriptionView } from "../services.js";

export const PUSH_LABEL_MAX = 60;
export const PUSH_ENDPOINT_MAX = 2000;
const KEY_MAX = 200;

const BLOCKED_SUFFIXES = [".local", ".internal", ".cluster.local", ".svc"];

/**
 * True for an endpoint brokk-core may send to: `https:`, a host name that
 * is not an IP address, not `localhost` and not under `.local`,
 * `.internal`, `.cluster.local` or `.svc`. Keeps brokk-core from being
 * pointed at an address on the internal network.
 */
export function endpointAllowed(endpoint: string): boolean {
  if (endpoint.length > PUSH_ENDPOINT_MAX) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "" || host.startsWith("[") || isIP(host) !== 0) return false;
  if (!host.includes(".")) return false; // localhost and other bare names
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  return !BLOCKED_SUFFIXES.some((s) => host.endsWith(s));
}

const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

export interface SubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string | null;
}

/** Checks a POST body; `bad_input` with the field otherwise. */
export function parseSubscription(input: unknown): SubscriptionInput {
  if (typeof input !== "object" || input === null || Array.isArray(input))
    throw new ServiceError("bad_input", "endpoint");
  const b = input as Record<string, unknown>;
  const endpoint = b["endpoint"];
  if (typeof endpoint !== "string" || !endpointAllowed(endpoint))
    throw new ServiceError("bad_input", "endpoint");
  const keys = b["keys"];
  if (typeof keys !== "object" || keys === null)
    throw new ServiceError("bad_input", "keys");
  const { p256dh, auth } = keys as Record<string, unknown>;
  for (const k of [p256dh, auth]) {
    if (typeof k !== "string" || k.length > KEY_MAX || !BASE64URL.test(k))
      throw new ServiceError("bad_input", "keys");
  }
  const label = b["label"];
  if (
    label !== undefined &&
    label !== null &&
    (typeof label !== "string" ||
      label.trim() === "" ||
      label.length > PUSH_LABEL_MAX ||
      /[\r\n]/.test(label))
  )
    throw new ServiceError("bad_input", "label");
  return {
    endpoint,
    p256dh: p256dh as string,
    auth: auth as string,
    label: typeof label === "string" ? label.trim() : null,
  };
}

/** Stores a subscription; the same endpoint again updates it and keeps its id. */
export async function upsertSubscription(
  q: Q,
  s: SubscriptionInput,
  userId: string,
): Promise<string> {
  // Phase 11: a browser another user signs in to again becomes theirs.
  const rows = await q<{ id: string }[]>`
    insert into push_subscriptions (endpoint, p256dh, auth, label, created_at, user_id)
    values (${s.endpoint}, ${s.p256dh}, ${s.auth}, ${s.label}, ${iso(now())}::timestamptz, ${userId})
    on conflict (endpoint) do update set
      user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
      label = coalesce(excluded.label, push_subscriptions.label),
      failure_count = 0, last_failure_at = null, disabled_at = null
    returning id`;
  return (rows[0] as { id: string }).id;
}

interface SubscriptionRow {
  id: string;
  label: string | null;
  created_at: string;
  last_success_at: string | null;
  failure_count: number;
  disabled_at: string | null;
}

export async function listSubscriptions(
  q: Q,
  userId: string,
): Promise<PushSubscriptionView[]> {
  const rows = await q<SubscriptionRow[]>`
    select id, label, created_at, last_success_at, failure_count, disabled_at
    from push_subscriptions where user_id = ${userId} order by created_at desc, id desc`;
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    createdAt: isoOrNull(r.created_at) as string,
    lastSuccessAt: isoOrNull(r.last_success_at),
    failing: r.failure_count > 0 || r.disabled_at !== null,
  }));
}

export async function deleteSubscription(q: Q, id: string): Promise<void> {
  if (!isUuid(id)) throw new ServiceError("not_found");
  const rows =
    await q`delete from push_subscriptions where id = ${id} returning id`;
  if (rows.length === 0) throw new ServiceError("not_found");
}

export interface ActiveSubscription {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Every subscription of the user with no `disabled_at`. */
export function activeSubscriptions(
  q: Q,
  userId: string,
): Promise<ActiveSubscription[]> {
  return q<ActiveSubscription[]>`
    select id, endpoint, p256dh, auth from push_subscriptions
    where disabled_at is null and user_id = ${userId} order by created_at`;
}

export async function countSubscriptions(q: Q): Promise<number> {
  const rows = await q<{ n: number }[]>`
    select count(*)::int as n from push_subscriptions`;
  return rows[0]?.n ?? 0;
}

export async function markSent(q: Q, id: string): Promise<void> {
  await q`update push_subscriptions set last_success_at = ${iso(now())}::timestamptz,
    failure_count = 0 where id = ${id}`;
}

export async function markFailed(q: Q, id: string): Promise<void> {
  await q`update push_subscriptions set last_failure_at = ${iso(now())}::timestamptz,
    failure_count = failure_count + 1 where id = ${id}`;
}

export async function markGone(q: Q, id: string): Promise<void> {
  await q`delete from push_subscriptions where id = ${id}`;
}
