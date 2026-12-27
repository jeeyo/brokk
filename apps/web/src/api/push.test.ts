// The push calls: paths, bodies, the key's 404 when push is off, and the
// browser-side helpers.

import { describe, expect, it } from "vitest";
import { ApiError } from "./client";
import { base64UrlToBytes, createPushApi, subscriptionInput } from "./push";

const ID = "33333333-3333-4333-8333-333333333333";

function recorder(status = 200, body: unknown = {}) {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return status === 204
      ? new Response(null, { status })
      : new Response(JSON.stringify(body), { status });
  };
  return { seen, fetchFn };
}

describe("push api", () => {
  it("reads the key, and null when push is off", async () => {
    const on = recorder(200, { publicKey: "BAAA" });
    expect(await createPushApi(on.fetchFn).key()).toBe("BAAA");
    expect(on.seen[0]?.url).toBe("/api/push/key");
    const off = recorder(404, { error: "not_found" });
    expect(await createPushApi(off.fetchFn).key()).toBeNull();
    const broken = recorder(500, { error: "internal" });
    await expect(createPushApi(broken.fetchFn).key()).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  it("subscribes with the subscription and label, removes by id, tests with no body", async () => {
    const r = recorder(201, { id: ID });
    const push = createPushApi(r.fetchFn);
    const input = {
      endpoint: "https://push.example.test/push/1",
      keys: { p256dh: "p", auth: "a" },
      label: "Phone",
    };
    expect(await push.subscribe(input)).toEqual({ id: ID });
    expect(r.seen[0]?.init?.method).toBe("POST");
    expect(r.seen[0]?.url).toBe("/api/push/subscriptions");
    expect(JSON.parse(String(r.seen[0]?.init?.body))).toEqual(input);

    const d = recorder(204);
    await createPushApi(d.fetchFn).remove(ID);
    expect([d.seen[0]?.init?.method, d.seen[0]?.url]).toEqual([
      "DELETE",
      `/api/push/subscriptions/${ID}`,
    ]);

    const t = recorder(200, { sent: 1, gone: 0, failed: 0 });
    expect(await createPushApi(t.fetchFn).test()).toEqual({
      sent: 1,
      gone: 0,
      failed: 0,
    });
    expect(t.seen[0]?.url).toBe("/api/push/test");
    expect(t.seen[0]?.init?.body).toBeUndefined();
  });

  it("makes the registration body from subscription.toJSON()", () => {
    const json = {
      endpoint: "https://push.example.test/push/1",
      keys: { p256dh: "p", auth: "a" },
    };
    expect(subscriptionInput(json, "  Phone  ")).toEqual({
      ...json,
      label: "Phone",
    });
    expect(subscriptionInput(json, "   ")).toEqual(json);
    expect(subscriptionInput(json, "x".repeat(80))?.label).toHaveLength(60);
    expect(subscriptionInput({ endpoint: json.endpoint })).toBeNull();
  });

  it("decodes URL-safe base64 keys", () => {
    expect(Array.from(base64UrlToBytes("-_8"))).toEqual([251, 255]);
    expect(Array.from(base64UrlToBytes("AQID"))).toEqual([1, 2, 3]);
  });
});
