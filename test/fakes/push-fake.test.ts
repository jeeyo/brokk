import { describe, expect, it } from "vitest";
import { createPushFake } from "./push-fake.ts";

const post = (
  path: string,
  body?: string | Uint8Array<ArrayBuffer>,
  headers?: Record<string, string>,
) =>
  new Request(`http://push.example.test${path}`, {
    method: "POST",
    ...(body === undefined ? {} : { body }),
    ...(headers ? { headers } : {}),
  });

describe("push fake", () => {
  it("answers 201, records headers and body length, never the body", async () => {
    const fake = createPushFake();
    const res = await fake.handle(
      post("/push/a1", new Uint8Array([1, 2, 3, 4]), {
        TTL: "60",
        Urgency: "high",
        Topic: "line-disconnect",
        "Content-Encoding": "aes128gcm",
        Authorization: "vapid t=x, k=y",
      }),
    );
    expect(res.status).toBe(201);
    const log = (await (
      await fake.handle(new Request("http://push.example.test/fake/log"))
    ).json()) as unknown[];
    expect(log).toEqual([
      expect.objectContaining({
        id: "a1",
        status: 201,
        ttl: "60",
        urgency: "high",
        topic: "line-disconnect",
        contentEncoding: "aes128gcm",
        vapid: true,
        bodyBytes: 4,
      }),
    ]);
  });

  it("answers 410 for a gone id, and forgets on reset", async () => {
    const fake = createPushFake();
    await fake.handle(post("/fake/gone", JSON.stringify({ id: "b2" })));
    expect((await fake.handle(post("/push/b2", "x"))).status).toBe(410);
    await fake.handle(post("/fake/reset"));
    expect(fake.records).toHaveLength(0);
    expect((await fake.handle(post("/push/b2", "x"))).status).toBe(201);
  });
});
