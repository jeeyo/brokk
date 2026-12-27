// Sends an encrypted notification to every browser (Phase 6 addendum,
// "Sending"), with web-push 3.6.7.
//
// The payload is the PushMessage as JSON, encrypted by web-push for each
// subscription. A 404 or 410 answer deletes the subscription; another
// failure counts on the row; a success resets it. Sends run after the
// database work they follow has committed, so a slow push service delays
// nothing else. Nothing of the payload, the endpoint or the keys is logged.

import webpush from "web-push";
import { getLogger, getTracer, SpanKind, errorType } from "@brokk/telemetry";
import type { PushConfig } from "../config.js";
import { outputInstruments } from "../observe/output-instruments.js";
import type { Q } from "../runs/sql.js";
import {
  activeSubscriptions,
  markFailed,
  markGone,
  markSent,
  type ActiveSubscription,
} from "./subscriptions.js";

const log = getLogger("push");

export type PushKind = "alert" | "disconnect" | "pause" | "test" | "message";

export interface PushMessage {
  kind: PushKind;
  /** At most 80 characters. */
  title: string;
  /** A fixed sentence. */
  body: string;
  /** A path in the web UI. */
  url: string;
  /** Replaces an earlier notification with the same tag. */
  tag: string;
}

export interface PushOptions {
  TTL: number;
  urgency: "high" | "normal";
  topic?: string;
  timeout: number;
  vapidDetails: { subject: string; publicKey: string; privateKey: string };
}

/** Delivers one encrypted push; answers the push service's HTTP status. */
export type PushTransport = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: PushOptions,
) => Promise<number>;

/** Production: web-push's own sendNotification. */
export const webPushTransport: PushTransport = async (sub, payload, opts) => {
  try {
    const result = await webpush.sendNotification(sub, payload, opts);
    return result.statusCode;
  } catch (err) {
    if (err instanceof webpush.WebPushError) return err.statusCode;
    throw err;
  }
};

/**
 * Tests: each request is built with web-push's `generateRequestDetails`
 * (the same headers and encrypted body sendNotification sends) and
 * delivered with fetch to `baseUrl` plus the endpoint's path (the push fake).
 */
export function testTransport(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
): PushTransport {
  return async (sub, payload, opts) => {
    const details = webpush.generateRequestDetails(sub, payload, opts);
    const target = new URL(new URL(details.endpoint).pathname, baseUrl);
    const res = await fetchFn(target, {
      method: "POST",
      headers: details.headers,
      body: details.body ? new Uint8Array(details.body) : null,
      signal: AbortSignal.timeout(opts.timeout),
    });
    await res.arrayBuffer().catch(() => undefined);
    return res.status;
  };
}

export interface PushResult {
  sent: number;
  gone: number;
  failed: number;
}

export interface PushSender {
  /** Phase 11: to every browser of one user. */
  sendToAll(message: PushMessage, userId: string): Promise<PushResult>;
}

/** The options for a kind: TTL, urgency and topic (addendum, "Sending"). */
export function pushOptions(
  message: PushMessage,
  config: Pick<
    PushConfig,
    "publicKey" | "privateKey" | "subject" | "timeoutMs"
  >,
): PushOptions {
  const system = message.kind === "disconnect" || message.kind === "pause";
  // A bot message is kept and delivered like an alert: high urgency, so a
  // sleeping Android phone is woken rather than the push held, and a day's
  // TTL, so one held overnight is not dropped.
  const owner = message.kind === "alert" || message.kind === "message";
  return {
    TTL: owner ? 86_400 : 3_600,
    urgency: owner || message.kind === "disconnect" ? "high" : "normal",
    ...(system ? { topic: message.tag } : {}),
    timeout: config.timeoutMs,
    vapidDetails: {
      subject: config.subject,
      publicKey: config.publicKey,
      privateKey: config.privateKey,
    },
  };
}

export function createPushSender(deps: {
  sql: Q;
  config: PushConfig;
  transport?: PushTransport;
}): PushSender {
  const transport =
    deps.transport ??
    (deps.config.testTransportUrl
      ? testTransport(deps.config.testTransportUrl)
      : webPushTransport);
  if (deps.config.testTransportUrl && !deps.transport)
    log.warn("push.test_transport");

  async function sendOne(
    sub: ActiveSubscription,
    message: PushMessage,
    payload: string,
    options: PushOptions,
  ): Promise<"sent" | "gone" | "failed"> {
    const span = getTracer("push").startSpan("push.send", {
      kind: SpanKind.CLIENT,
      attributes: { "push.kind": message.kind, "subscription.id": sub.id },
    });
    const t0 = performance.now();
    let outcome: "sent" | "gone" | "failed";
    try {
      const status = await transport(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        payload,
        options,
      );
      span.setAttribute("push.status", status);
      if (status >= 200 && status < 300) outcome = "sent";
      else if (status === 404 || status === 410) outcome = "gone";
      else outcome = "failed";
    } catch (err) {
      span.setAttribute("error.type", errorType(err));
      outcome = "failed";
    }
    const durationMs = Math.round(performance.now() - t0);
    span.setAttribute("outcome", outcome);
    span.end();
    try {
      if (outcome === "sent") await markSent(deps.sql, sub.id);
      else if (outcome === "gone") await markGone(deps.sql, sub.id);
      else await markFailed(deps.sql, sub.id);
    } catch {
      // The row may be gone already; the push's outcome stands.
    }
    outputInstruments().push(message.kind, outcome, durationMs);
    const fields = {
      "push.kind": message.kind,
      "subscription.id": sub.id,
      duration_ms: durationMs,
    };
    if (outcome === "sent") log.info("push.sent", fields);
    else if (outcome === "gone") log.info("push.gone", fields);
    else log.warn("push.failed", fields);
    return outcome;
  }

  return {
    async sendToAll(message, userId) {
      const payload = JSON.stringify(message);
      const options = pushOptions(message, deps.config);
      const subs = await activeSubscriptions(deps.sql, userId);
      const outcomes = await Promise.all(
        subs.map((s) => sendOne(s, message, payload, options)),
      );
      return {
        sent: outcomes.filter((o) => o === "sent").length,
        gone: outcomes.filter((o) => o === "gone").length,
        failed: outcomes.filter((o) => o === "failed").length,
      };
    },
  };
}
