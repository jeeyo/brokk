// Web Push without a database: the endpoint check, the body check, the
// options per kind, and a send through web-push's request builder to the
// push fake, decrypted here with the test subscription's private key
// (RFC 8291, aes128gcm).

import { describe, expect, it } from "vitest";
import { createPushFake } from "../../../../test/fakes/push-fake.ts";
import type { Q } from "../runs/sql.js";
import { ServiceError } from "../services.js";
import {
  alertPush,
  disconnectPush,
  messagePush,
  pausePush,
  testPush,
} from "./messages.js";
import { createPushSender, pushOptions, testTransport } from "./send.js";
import { endpointAllowed, parseSubscription } from "./subscriptions.js";
import {
  decryptPush,
  testPushConfig,
  testSubscriptionKeys,
} from "./push-test-support.js";

describe("endpointAllowed", () => {
  it.each([
    ["https://fcm.googleapis.com/fcm/send/abc", true],
    ["https://push.example.test/push/1", true],
    ["http://fcm.googleapis.com/x", false],
    ["https://10.0.0.5/x", false],
    ["https://[::1]/x", false],
    ["https://localhost/x", false],
    ["https://pushsvc/x", false],
    ["https://printer.local/x", false],
    ["https://db.internal/x", false],
    ["https://brokk-core.brokk.svc.cluster.local/x", false],
    ["https://brokk-core.brokk.svc/x", false],
    ["https://user:pw@push.example.test/x", false],
    ["not a url", false],
    [`https://push.example.test/${"x".repeat(2000)}`, false],
  ])("%s -> %s", (endpoint, allowed) => {
    expect(endpointAllowed(endpoint)).toBe(allowed);
  });
});

describe("parseSubscription", () => {
  const keys = testSubscriptionKeys().keys;
  const field = (input: unknown) => {
    try {
      parseSubscription(input);
      return "ok";
    } catch (err) {
      return err instanceof ServiceError ? err.field : "other";
    }
  };
  it("accepts the browser's subscription with a label", () => {
    expect(
      parseSubscription({
        endpoint: "https://push.example.test/push/1",
        keys,
        label: " Phone ",
      }),
    ).toEqual({
      endpoint: "https://push.example.test/push/1",
      p256dh: keys.p256dh,
      auth: keys.auth,
      label: "Phone",
    });
  });
  it("names the bad field", () => {
    expect(field({ endpoint: "https://127.0.0.1/x", keys })).toBe("endpoint");
    expect(field({ endpoint: "https://push.example.test/1" })).toBe("keys");
    expect(
      field({
        endpoint: "https://push.example.test/1",
        keys: { p256dh: "a b", auth: "x" },
      }),
    ).toBe("keys");
    expect(
      field({
        endpoint: "https://push.example.test/1",
        keys,
        label: "x".repeat(61),
      }),
    ).toBe("label");
  });
});

describe("messages", () => {
  it("hold only a title, a fixed sentence, a path and a tag", () => {
    const id = "11111111-2222-4333-8444-555555555555";
    expect(
      alertPush({ alertId: id, title: null, botName: "digester" }),
    ).toEqual({
      kind: "alert",
      title: "New alert",
      body: "From digester. Open brokk to read it.",
      url: `/alerts?focus=${id}`,
      tag: `alert-${id}`,
    });
    expect(
      alertPush({ alertId: id, title: "x".repeat(100), botName: "b" }).title,
    ).toHaveLength(80);
    expect(disconnectPush().url).toBe("/integrations");
    const pause = pausePush({
      kind: "trigger",
      id,
      botId: "b1",
      botName: "digester",
      label: "groups",
    });
    expect(pause).toMatchObject({
      title: "Trigger paused",
      body: "digester's trigger groups failed 3 times in a row.",
      url: "/bots/b1",
      tag: "pause-11111111",
    });
    expect(testPush().url).toBe("/alerts");
  });

  it("name the bot of a new message with a short plain preview", () => {
    const botId = "22222222-3333-4444-5555-666666666666";
    expect(
      messagePush({
        botId,
        botName: "digester",
        text: "## Today\n\n- **3** new posts in [the group](https://x.y)\n- `nothing` urgent",
        messageId: "abcdef12-3456-7890-abcd-ef1234567890",
      }),
    ).toEqual({
      kind: "message",
      title: "digester",
      body: "Today 3 new posts in the group nothing urgent",
      url: `/bots/${botId}`,
      tag: "message-abcdef123456",
    });
    const m = { botId, botName: "d", messageId: "m1" };
    const long = messagePush({ ...m, text: "a".repeat(500) });
    expect(long.body).toHaveLength(120);
    expect(long.body.endsWith("…")).toBe(true);
    expect(messagePush({ ...m, text: "```\ncode\n```" }).body).toBe(
      "New message. Open brokk to read it.",
    );
  });

  it("keep a bot message a day, at high urgency, with no topic", () => {
    const opts = pushOptions(
      messagePush({ botId: "b", botName: "n", text: "hi", messageId: "m" }),
      testPushConfig(),
    );
    expect(opts).toMatchObject({ TTL: 86_400, urgency: "high" });
    expect(opts.topic).toBeUndefined();
  });

  it("use TTL, urgency and topic by kind", () => {
    const c = testPushConfig();
    expect(
      pushOptions(alertPush({ alertId: "a", title: null, botName: "b" }), c),
    ).toMatchObject({
      TTL: 86_400,
      urgency: "high",
      timeout: 10_000,
    });
    expect(
      pushOptions(alertPush({ alertId: "a", title: null, botName: "b" }), c)
        .topic,
    ).toBeUndefined();
    expect(pushOptions(disconnectPush(), c)).toMatchObject({
      TTL: 3_600,
      urgency: "high",
      topic: "line-disconnect",
    });
    const pause = pausePush({
      kind: "timer",
      id: "abcdef12-0000",
      botId: "b",
      botName: "n",
      label: "l",
    });
    expect(pushOptions(pause, c)).toMatchObject({
      TTL: 3_600,
      urgency: "normal",
      topic: "pause-abcdef12",
    });
  });
});

/** A stand-in for the four queries send.ts makes. */
function subscriptionsSql(
  subs: { id: string; endpoint: string; p256dh: string; auth: string }[],
  log: string[],
): Q {
  return ((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    if (text.includes("delete from push_subscriptions"))
      log.push(`gone ${String(values[0])}`);
    else if (text.includes("select id, endpoint")) return Promise.resolve(subs);
    else if (text.includes("failure_count = failure_count + 1"))
      log.push(`failed ${String(values[1])}`);
    else if (text.includes("last_success_at"))
      log.push(`sent ${String(values[1])}`);
    return Promise.resolve([]);
  }) as unknown as Q;
}

describe("sendToAll through the test transport", () => {
  it("sends one encrypted push per subscription; a 410 deletes it", async () => {
    const fake = createPushFake();
    const fetchFn = ((input: URL, init: RequestInit) =>
      fake.handle(new Request(input, init))) as unknown as typeof fetch;
    const phone = testSubscriptionKeys();
    const laptop = testSubscriptionKeys();
    const log: string[] = [];
    const sql = subscriptionsSql(
      [
        {
          id: "s1",
          endpoint: "https://push.example.test/push/p1",
          ...phone.keys,
        },
        {
          id: "s2",
          endpoint: "https://push.example.test/push/p2",
          ...laptop.keys,
        },
      ],
      log,
    );
    await fake.handle(
      new Request("http://x/fake/gone", {
        method: "POST",
        body: JSON.stringify({ id: "p2" }),
      }),
    );
    const sender = createPushSender({
      sql,
      config: testPushConfig(),
      transport: testTransport("http://push-fake.example.test", fetchFn),
    });
    const alertText = "SECRET-ALERT-TEXT-5c1f";
    const message = alertPush({
      alertId: "a-1",
      title: "Lunch moved",
      botName: "digester",
    });
    const result = await sender.sendToAll(
      message,
      "00000000-0000-4000-8000-000000000001",
    );
    expect(result).toEqual({ sent: 1, gone: 1, failed: 0 });
    expect(log.sort()).toEqual(["gone s2", "sent s1"]);

    const i = fake.records.findIndex((r) => r.id === "p1");
    const record = fake.records[i];
    expect(record).toMatchObject({
      ttl: "86400",
      urgency: "high",
      contentEncoding: "aes128gcm",
      vapid: true,
    });
    const raw = fake.bodies[i] as Uint8Array;
    expect(Buffer.from(raw).toString("latin1")).not.toContain("Lunch moved");
    const payload = JSON.parse(decryptPush(raw, phone)) as Record<
      string,
      string
    >;
    expect(payload).toEqual({
      kind: "alert",
      title: "Lunch moved",
      body: "From digester. Open brokk to read it.",
      url: "/alerts?focus=a-1",
      tag: "alert-a-1",
    });
    expect(JSON.stringify(payload)).not.toContain(alertText);
  });

  it("counts a failure without throwing", async () => {
    const log: string[] = [];
    const k = testSubscriptionKeys();
    const sender = createPushSender({
      sql: subscriptionsSql(
        [{ id: "s1", endpoint: "https://push.example.test/push/p", ...k.keys }],
        log,
      ),
      config: testPushConfig(),
      transport: async () => {
        throw new Error("network");
      },
    });
    expect(
      await sender.sendToAll(
        testPush(),
        "00000000-0000-4000-8000-000000000001",
      ),
    ).toEqual({
      sent: 0,
      gone: 0,
      failed: 1,
    });
    expect(log).toEqual(["failed s1"]);
  });
});
