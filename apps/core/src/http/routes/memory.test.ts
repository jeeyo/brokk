// The memory routes against a test double of the memory service: owner
// only, the same-origin check on changes, no-store, how each route calls the
// service, query checks and error answers.

import { describe, expect, it, vi } from "vitest";
import { OidcLogin } from "../../auth/oidc.js";
import {
  MemorySessionStore,
  SESSION_COOKIE,
  Sessions,
  sign,
} from "../../auth/session.js";
import type { MemoryPageView, MemoryService } from "../../memory/types.js";
import { ServiceError, type Services } from "../../services.js";
import { testConfig } from "../../test-support.js";
import { buildServer } from "../server.js";

const BOT = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const origin = testConfig.publicOrigin;

const page: MemoryPageView = {
  id: ID,
  scope: "private",
  botId: BOT,
  writer: null,
  title: "Somchai",
  chars: 30,
  writtenBy: "run",
  runOrigin: "trigger",
  marked: true,
  updatedAt: "2026-11-18T06:00:00+07:00",
  text: "Somchai moved to Chiang Mai.",
  links: [],
  version: 3,
  source: {
    runId: RUN,
    requestId: null,
    eventCount: 2,
    messages: [],
    messagesGone: 0,
  },
  createdAt: "2026-11-17T06:00:00+07:00",
};

function memoryDouble() {
  return {
    list: vi.fn<MemoryService["list"]>(async () => []),
    get: vi.fn<MemoryService["get"]>(async () => page),
    update: vi.fn<MemoryService["update"]>(async () => page),
    remove: vi.fn<MemoryService["remove"]>(async () => undefined),
  };
}

function setup() {
  const store = new MemorySessionStore();
  const sessions = new Sessions(testConfig.sessionKey, store);
  const memory = memoryDouble();
  // Only the memory service is used by these routes; the rest is never called.
  const services = new Proxy(
    {
      memory,
      owners: { of: async () => "00000000-0000-4000-8000-000000000001" },
    } as unknown as Services,
    {
      get: (target, key) =>
        key in target ? target[key as keyof Services] : new Proxy({}, {}),
    },
  );
  const app = buildServer({
    publicOrigin: origin,
    sessions,
    login: new OidcLogin({ config: testConfig, sessions }),
    checkDatabase: async () => true,
    webDist: "/nonexistent-web-dist",
    services,
  });
  const cookie = async () => {
    const now = new Date();
    const row = await store.create(
      testConfig.ownerSubject,
      null,
      now,
      new Date(now.getTime() + 60_000),
    );
    return `${SESSION_COOKIE}=${row.id}.${sign(testConfig.sessionKey, row.id)}`;
  };
  return { app, memory, cookie };
}

describe("memory routes", () => {
  it("answers without a session, calling nothing", async () => {
    const { app, memory } = setup();
    for (const [method, url] of [
      ["GET", "/api/memory"],
      ["GET", `/api/memory/${ID}`],
      ["PATCH", `/api/memory/${ID}`],
      ["DELETE", `/api/memory/${ID}`],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { origin },
        ...(method === "PATCH" ? { payload: { version: 1 } } : {}),
      });
      // A change without a session is stopped by the same-origin hook first.
      expect(res.statusCode, `${method} ${url}`).toBe(
        method === "GET" ? 401 : 403,
      );
    }
    expect(memory.list).not.toHaveBeenCalled();
    expect(memory.get).not.toHaveBeenCalled();
    expect(memory.update).not.toHaveBeenCalled();
    expect(memory.remove).not.toHaveBeenCalled();
    await app.close();
  });

  it("refuses a change from another origin or with no origin", async () => {
    const { app, memory, cookie } = setup();
    const c = await cookie();
    for (const headers of [
      { cookie: c, origin: "https://evil.example.test" },
      { cookie: c },
    ]) {
      const patch = await app.inject({
        method: "PATCH",
        url: `/api/memory/${ID}`,
        headers,
        payload: { version: 3, text: "x" },
      });
      expect(patch.statusCode).toBe(403);
      const del = await app.inject({
        method: "DELETE",
        url: `/api/memory/${ID}`,
        headers,
      });
      expect(del.statusCode).toBe(403);
    }
    expect(memory.update).not.toHaveBeenCalled();
    expect(memory.remove).not.toHaveBeenCalled();
    await app.close();
  });

  it("lists with the query passed on, no-store", async () => {
    const { app, memory, cookie } = setup();
    const headers = { cookie: await cookie() };
    const res = await app.inject({
      method: "GET",
      url: `/api/memory?botId=${BOT}&scope=private&q=${encodeURIComponent("ตลาดนัด")}&limit=20&before=${ID}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual([]);
    expect(memory.list.mock.calls[0]).toEqual([
      {
        userId: "00000000-0000-4000-8000-000000000001",
        botId: BOT,
        scope: "private",
        q: "ตลาดนัด",
        limit: 20,
        before: ID,
      },
    ]);
    await app.inject({ method: "GET", url: "/api/memory", headers });
    expect(memory.list.mock.calls[1]).toEqual([
      { userId: "00000000-0000-4000-8000-000000000001" },
    ]);
    await app.close();
  });

  it("checks list queries without calling the service", async () => {
    const { app, memory, cookie } = setup();
    const headers = { cookie: await cookie() };
    for (const [url, field] of [
      ["/api/memory?botId=x", "botId"],
      ["/api/memory?scope=public", "scope"],
      ["/api/memory?limit=0", "limit"],
      ["/api/memory?limit=500", "limit"],
      ["/api/memory?q=a&q=b", "q"],
      [`/api/memory?q=${"x".repeat(900)}`, "q"],
    ] as const) {
      const res = await app.inject({ method: "GET", url, headers });
      expect(res.statusCode, url).toBe(400);
      expect(res.json(), url).toEqual({ error: "bad_input", field });
    }
    expect(memory.list).not.toHaveBeenCalled();
    await app.close();
  });

  it("passes the service's own refusal of q on", async () => {
    const { app, memory, cookie } = setup();
    memory.list.mockRejectedValue(new ServiceError("bad_input", "q"));
    const res = await app.inject({
      method: "GET",
      url: "/api/memory?q=a",
      headers: { cookie: await cookie() },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "bad_input", field: "q" });
    await app.close();
  });

  it("reads one page, 404 for a non-UUID without calling the service", async () => {
    const { app, memory, cookie } = setup();
    const headers = { cookie: await cookie() };
    const res = await app.inject({
      method: "GET",
      url: `/api/memory/${ID.toUpperCase()}`,
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual(page);
    expect(memory.get.mock.calls).toEqual([[ID]]);
    const bad = await app.inject({
      method: "GET",
      url: "/api/memory/not-a-uuid",
      headers,
    });
    expect(bad.statusCode).toBe(404);
    expect(bad.json()).toEqual({ error: "not_found" });
    expect(memory.get).toHaveBeenCalledTimes(1);
    memory.get.mockRejectedValue(new ServiceError("not_found"));
    const gone = await app.inject({
      method: "GET",
      url: `/api/memory/${ID}`,
      headers,
    });
    expect(gone.statusCode).toBe(404);
    await app.close();
  });

  it("passes a correction's body to the service as it came", async () => {
    const { app, memory, cookie } = setup();
    const body = { text: "Somchai lives in Bangkok.", version: 3 };
    const res = await app.inject({
      method: "PATCH",
      url: `/api/memory/${ID}`,
      headers: { cookie: await cookie(), origin },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(memory.update.mock.calls).toEqual([[ID, body]]);
    await app.close();
  });

  it("answers 409 conflict for a stale version and for a taken title", async () => {
    const { app, memory, cookie } = setup();
    memory.update
      .mockRejectedValueOnce(new ServiceError("conflict"))
      .mockRejectedValueOnce(new ServiceError("conflict", "title"))
      .mockRejectedValueOnce(new ServiceError("bad_input", "version"));
    const headers = { cookie: await cookie(), origin };
    const url = `/api/memory/${ID}`;
    const stale = await app.inject({
      method: "PATCH",
      url,
      headers,
      payload: { text: "x", version: 1 },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toEqual({ error: "conflict" });
    const taken = await app.inject({
      method: "PATCH",
      url,
      headers,
      payload: { title: "Other", version: 3 },
    });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toEqual({ error: "conflict", field: "title" });
    const noVersion = await app.inject({
      method: "PATCH",
      url,
      headers,
      payload: { text: "x" },
    });
    expect(noVersion.statusCode).toBe(400);
    expect(noVersion.json()).toEqual({ error: "bad_input", field: "version" });
    await app.close();
  });

  it("deletes a page with 204", async () => {
    const { app, memory, cookie } = setup();
    const headers = { cookie: await cookie(), origin };
    const res = await app.inject({
      method: "DELETE",
      url: `/api/memory/${ID}`,
      headers,
    });
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe("");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(memory.remove.mock.calls).toEqual([[ID]]);
    memory.remove.mockRejectedValue(new ServiceError("not_found"));
    const again = await app.inject({
      method: "DELETE",
      url: `/api/memory/${ID}`,
      headers,
    });
    expect(again.statusCode).toBe(404);
    await app.close();
  });
});
