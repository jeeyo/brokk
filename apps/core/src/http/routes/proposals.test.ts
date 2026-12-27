// Phase 5 routes: /api/proposals against a services double (the owner
// check, the same-origin check, the id-only approve, error answers), and the
// calendar server in GET /api/integrations and
// GET /api/integrations/caldav/collections through a Registry holding the
// in-process CalDAV double.

import { describe, expect, it, vi } from "vitest";
import { OidcLogin } from "../../auth/oidc.js";
import {
  MemorySessionStore,
  SESSION_COOKIE,
  Sessions,
  sign,
} from "../../auth/session.js";
import { CALDAV_DEFAULTS } from "../../config.js";
import type { HeartbeatReader } from "../../integrations/connection.js";
import {
  Registry,
  caldavAccess,
  integrationsFromConfig,
  setCaldavAccess,
} from "../../integrations/registry.js";
import { CaldavDouble, DOUBLE_TOKEN } from "../../requests/caldav-double.js";
import { ServiceError, type Services } from "../../services.js";
import { testConfig } from "../../test-support.js";
import { buildServer } from "../server.js";
import { CALDAV_DECLARATION, LINE_DECLARATION } from "@brokk/integration-api";

const ID = "22222222-2222-4222-8222-222222222222";
const BOT = "11111111-1111-4111-8111-111111111111";
const origin = testConfig.publicOrigin;

const noHeartbeats: HeartbeatReader = {
  between: async () => [],
  latestAtOrBefore: async () => undefined,
  latestPerAccount: async () => new Map(),
};

function setup(o: { registry?: Registry } = {}) {
  const store = new MemorySessionStore();
  const sessions = new Sessions(testConfig.sessionKey, store);
  const proposals = {
    list: vi.fn(async () => []),
    get: vi.fn(async () => ({ requestId: ID })),
    approve: vi.fn(async () => ({ requestId: ID, state: "approved" })),
    dismiss: vi.fn(async () => ({ requestId: ID, state: "dismissed" })),
    retry: vi.fn(async (): Promise<unknown> => {
      throw new ServiceError("not_failed");
    }),
    collections: vi.fn(async () => []),
    start: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const services = new Proxy(
    {
      proposals,
      owners: { of: async () => "00000000-0000-4000-8000-000000000001" },
    },
    {
      get: (t, k) =>
        k in t
          ? (t as Record<string | symbol, unknown>)[k]
          : new Proxy({}, { get: () => vi.fn() }),
    },
  ) as unknown as Services;
  const app = buildServer({
    publicOrigin: origin,
    sessions,
    login: new OidcLogin({ config: testConfig, sessions }),
    checkDatabase: async () => true,
    webDist: "/nonexistent-web-dist",
    services,
    ...(o.registry ? { registry: o.registry } : {}),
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
  return { app, proposals, cookie };
}

describe("proposal routes", () => {
  it("answers 401 without the owner's session", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/api/proposals" });
    expect(res.statusCode).toBe(401);
  });

  it("lists with state, botId, before and limit, and gets one", async () => {
    const { app, proposals, cookie } = setup();
    const c = await cookie();
    const res = await app.inject({
      method: "GET",
      url: `/api/proposals?state=failed&botId=${BOT}&limit=20&before=${ID}`,
      headers: { cookie: c },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(proposals.list).toHaveBeenCalledWith({
      userId: "00000000-0000-4000-8000-000000000001",
      state: "failed",
      botId: BOT,
      limit: 20,
      before: ID,
    });
    const bad = await app.inject({
      method: "GET",
      url: "/api/proposals?state=nope",
      headers: { cookie: c },
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: "bad_input", field: "state" });
    const one = await app.inject({
      method: "GET",
      url: `/api/proposals/${ID}`,
      headers: { cookie: c },
    });
    expect(one.statusCode).toBe(200);
    expect(proposals.get).toHaveBeenCalledWith(ID);
  });

  it("approves with the id only: a body is ignored", async () => {
    const { app, proposals, cookie } = setup();
    const res = await app.inject({
      method: "POST",
      url: `/api/proposals/${ID}/approve`,
      headers: {
        cookie: await cookie(),
        origin,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ title: "something else", collection: "x" }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ requestId: ID, state: "approved" });
    expect(proposals.approve).toHaveBeenCalledWith(ID);
    expect(proposals.approve.mock.calls[0]).toHaveLength(1);
  });

  it("refuses a change from another origin, and answers 409 not_failed and 404 for a bad id", async () => {
    const { app, proposals, cookie } = setup();
    const c = await cookie();
    const cross = await app.inject({
      method: "POST",
      url: `/api/proposals/${ID}/approve`,
      headers: { cookie: c, origin: "https://evil.example.test" },
    });
    expect(cross.statusCode).toBe(403);
    expect(proposals.approve).not.toHaveBeenCalled();
    const retry = await app.inject({
      method: "POST",
      url: `/api/proposals/${ID}/retry`,
      headers: { cookie: c, origin },
    });
    expect(retry.statusCode).toBe(409);
    expect(retry.json()).toEqual({ error: "not_failed" });
    const dismiss = await app.inject({
      method: "POST",
      url: `/api/proposals/not-an-id/dismiss`,
      headers: { cookie: c, origin },
    });
    expect(dismiss.statusCode).toBe(404);
  });
});

describe("the calendar server in the integration routes", () => {
  function registry(double: CaldavDouble) {
    const [caldav] = integrationsFromConfig(
      {
        features: new Set(["caldav"]),
        featureSettings: {
          BROKK_CALDAV_URL: "http://caldav.double.test",
          BROKK_CALDAV_API_TOKEN: DOUBLE_TOKEN,
        },
      },
      (input, init) => double.server.handle(new Request(String(input), init)),
    );
    return new Registry({
      integrations: [caldav as NonNullable<typeof caldav>],
      heartbeats: noHeartbeats,
    });
  }

  it("registers caldav with CALDAV_DECLARATION and the calendar settings", () => {
    const list = integrationsFromConfig({
      features: new Set(["line", "caldav"]),
      featureSettings: {
        BROKK_LINE_URL: "http://line.example.test",
        BROKK_LINE_API_TOKEN: "ab".repeat(32),
        BROKK_CALDAV_URL: "http://caldav.example.test",
        BROKK_CALDAV_API_TOKEN: "cd".repeat(32),
        BROKK_PROPOSAL_RETRY_SECONDS: "1",
      },
    });
    expect(list.map((i) => i.name)).toEqual(["line", "caldav"]);
    expect(list[0]?.expected).toBe(LINE_DECLARATION);
    expect(list[1]?.expected).toBe(CALDAV_DECLARATION);
    expect(list[1]?.coreReads).toEqual([]);
    expect(list[1]?.caldav).toMatchObject({
      ...CALDAV_DEFAULTS,
      proposalRetrySeconds: 1,
    });
  });

  it("lists caldav with connection none and its service from health; the banner state follows it", async () => {
    const double = new CaldavDouble();
    const reg = registry(double);
    try {
      const { app, cookie } = setup({ registry: reg });
      const c = await cookie();
      await reg.pollHealth();
      const res = await app.inject({
        method: "GET",
        url: "/api/integrations",
        headers: { cookie: c },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().integrations).toEqual([
        expect.objectContaining({
          name: "caldav",
          capabilities: ["read", "action"],
          connection: "none",
          service: "listening",
          periods: [],
        }),
      ]);
      expect(
        caldavAccess("00000000-0000-4000-8000-000000000001")?.reachable(),
      ).toBe(true);

      double.up = false;
      await reg.pollHealth();
      const down = await app.inject({
        method: "GET",
        url: "/api/integrations",
        headers: { cookie: c },
      });
      expect(down.json().integrations[0].service).toBe("connecting");
      expect(
        caldavAccess("00000000-0000-4000-8000-000000000001")?.reachable(),
      ).toBe(false);
    } finally {
      setCaldavAccess(undefined);
    }
  });

  it("answers the collections, and 503 unavailable when the calendar server cannot be reached", async () => {
    const double = new CaldavDouble();
    const reg = registry(double);
    try {
      const { app, cookie } = setup({ registry: reg });
      const c = await cookie();
      const res = await app.inject({
        method: "GET",
        url: "/api/integrations/caldav/collections",
        headers: { cookie: c },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        {
          id: "owner/brokk-events",
          name: "brokk events",
          kind: "events",
          brokk: true,
          writable: true,
        },
        {
          id: "owner/brokk-tasks",
          name: "brokk tasks",
          kind: "tasks",
          brokk: true,
          writable: true,
        },
        {
          id: "owner/personal",
          name: "Personal",
          kind: "events",
          brokk: false,
          writable: false,
        },
      ]);
      double.up = false;
      const down = await app.inject({
        method: "GET",
        url: "/api/integrations/caldav/collections",
        headers: { cookie: c },
      });
      expect(down.statusCode).toBe(503);
      expect(down.json()).toEqual({ error: "unavailable" });
      const anon = await app.inject({
        method: "GET",
        url: "/api/integrations/caldav/collections",
      });
      expect(anon.statusCode).toBe(401);
    } finally {
      setCaldavAccess(undefined);
    }
  });

  it("answers 404 for the collections with caldav off", async () => {
    const { app, cookie } = setup();
    const res = await app.inject({
      method: "GET",
      url: "/api/integrations/caldav/collections",
      headers: { cookie: await cookie() },
    });
    expect(res.statusCode).toBe(404);
  });
});
