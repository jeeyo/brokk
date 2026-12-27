// The Phase 3 routes against a test double of the services: the owner
// check, the same-origin check on every state-changing route, how each route
// calls its service, error answers, query checks and the event stream.

import { describe, expect, it, vi } from "vitest";
import { OidcLogin } from "../../auth/oidc.js";
import {
  MemorySessionStore,
  SESSION_COOKIE,
  Sessions,
  sign,
} from "../../auth/session.js";
import { ServiceError, type RunEvent, type Services } from "../../services.js";
import { testConfig } from "../../test-support.js";
import { buildServer } from "../server.js";
import { runLink, sseFrame, type RunLinkTemplates } from "./runs.js";

const BOT = "11111111-1111-4111-8111-111111111111";
/** Phase 11: the signed-in user (the first admin). */
const ME = "00000000-0000-4000-8000-000000000001";
const ID = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
/** Phase 11 step 5: the registry's viewer, the signed-in first admin. */
const VIEWER = { id: ME, role: "admin" };
const origin = testConfig.publicOrigin;

type Fn = ReturnType<typeof vi.fn>;
type Double = { [K in keyof Services]-?: Record<string, Fn> };

function notFound(): never {
  throw new ServiceError("not_found");
}

/** Every service method, answering not_found until a test sets it. */
function servicesDouble(): Double {
  const names: Record<keyof Required<Services>, string[]> = {
    bots: [
      "list",
      "create",
      "get",
      "update",
      "remove",
      "applyDefault",
      "putGrant",
      "removeGrant",
    ],
    schedules: [
      "listTimers",
      "createTimer",
      "updateTimer",
      "removeTimer",
      "resumeTimer",
      "listTriggers",
      "createTrigger",
      "updateTrigger",
      "removeTrigger",
      "resumeTrigger",
    ],
    conversations: [
      "list",
      "create",
      "get",
      "rename",
      "remove",
      "addTurn",
      "startFresh",
      "markRead",
    ],
    runs: [
      "list",
      "get",
      "queue",
      "cancel",
      "events",
      "markWrong",
      "removeWrong",
    ],
    requests: ["list", "get", "confirm", "dismiss", "retry"],
    outputs: [
      "feed",
      "removeFeedPost",
      "alerts",
      "markAlertRead",
      "removeAlert",
    ],
    memory: ["list", "get", "update", "remove"],
    proposals: [
      "list",
      "get",
      "approve",
      "dismiss",
      "retry",
      "collections",
      "start",
      "stop",
    ],
    views: ["get", "listForBot", "remove"],
    push: ["publicKey", "list", "subscribe", "remove", "test"],
    owners: ["of"],
    sandbox: [
      "config",
      "get",
      "openView",
      "stop",
      "deleteDisk",
      "getInternalAccess",
      "putInternalAccess",
      "checkScreen",
      "openScreen",
    ],
    registry: [
      "list",
      "get",
      "chats",
      "install",
      "publishPreview",
      "publish",
      "updatePreview",
      "update",
      "dismissUpdate",
      "setDeprecated",
      "unpublish",
      "removeBot",
      "removeVersion",
    ],
  };
  const out = {} as Double;
  for (const [service, methods] of Object.entries(names)) {
    const record: Record<string, Fn> = {};
    for (const m of methods) record[m] = vi.fn(async () => notFound());
    out[service as keyof Services] = record;
  }
  // Phase 11: every id belongs to the signed-in first admin.
  out.owners = {
    of: vi.fn(async () => "00000000-0000-4000-8000-000000000001"),
  };
  return out;
}

function setup(withServices = true, runLinks?: RunLinkTemplates) {
  const store = new MemorySessionStore();
  const sessions = new Sessions(testConfig.sessionKey, store);
  const services = servicesDouble();
  const app = buildServer({
    publicOrigin: origin,
    sessions,
    login: new OidcLogin({ config: testConfig, sessions }),
    checkDatabase: async () => true,
    webDist: "/nonexistent-web-dist",
    ...(withServices ? { services: services as unknown as Services } : {}),
    ...(runLinks ? { runLinks } : {}),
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
  return { app, services, cookie };
}

interface Case {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  url: string;
  service: keyof Services;
  fn: string;
  args: unknown[];
  status: number;
  body?: unknown;
}

const body = { any: "value" };

const cases: Case[] = [
  {
    method: "GET",
    url: "/api/bots",
    service: "bots",
    fn: "list",
    args: [ME],
    status: 200,
  },
  {
    method: "POST",
    url: "/api/bots",
    service: "bots",
    fn: "create",
    args: [body, ME],
    status: 201,
    body,
  },
  {
    method: "GET",
    url: `/api/bots/${BOT}`,
    service: "bots",
    fn: "get",
    args: [BOT],
    status: 200,
  },
  {
    method: "PATCH",
    url: `/api/bots/${BOT}`,
    service: "bots",
    fn: "update",
    args: [BOT, body],
    status: 200,
    body,
  },
  {
    method: "DELETE",
    url: `/api/bots/${BOT}`,
    service: "bots",
    fn: "remove",
    args: [BOT],
    status: 204,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/instructions/apply-default`,
    service: "bots",
    fn: "applyDefault",
    args: [BOT],
    status: 200,
  },
  {
    method: "PUT",
    url: `/api/bots/${BOT}/grants/line`,
    service: "bots",
    fn: "putGrant",
    args: [BOT, "line", body],
    status: 200,
    body,
  },
  {
    method: "DELETE",
    url: `/api/bots/${BOT}/grants/line`,
    service: "bots",
    fn: "removeGrant",
    args: [BOT, "line"],
    status: 204,
  },

  {
    method: "GET",
    url: `/api/bots/${BOT}/timers`,
    service: "schedules",
    fn: "listTimers",
    args: [BOT],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/timers`,
    service: "schedules",
    fn: "createTimer",
    args: [BOT, body],
    status: 201,
    body,
  },
  {
    method: "PATCH",
    url: `/api/timers/${ID}`,
    service: "schedules",
    fn: "updateTimer",
    args: [ID, body],
    status: 200,
    body,
  },
  {
    method: "DELETE",
    url: `/api/timers/${ID}`,
    service: "schedules",
    fn: "removeTimer",
    args: [ID],
    status: 204,
  },
  {
    method: "POST",
    url: `/api/timers/${ID}/resume`,
    service: "schedules",
    fn: "resumeTimer",
    args: [ID],
    status: 200,
  },
  {
    method: "GET",
    url: `/api/bots/${BOT}/triggers`,
    service: "schedules",
    fn: "listTriggers",
    args: [BOT],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/triggers`,
    service: "schedules",
    fn: "createTrigger",
    args: [BOT, body],
    status: 201,
    body,
  },
  {
    method: "PATCH",
    url: `/api/triggers/${ID}`,
    service: "schedules",
    fn: "updateTrigger",
    args: [ID, body],
    status: 200,
    body,
  },
  {
    method: "DELETE",
    url: `/api/triggers/${ID}`,
    service: "schedules",
    fn: "removeTrigger",
    args: [ID],
    status: 204,
  },
  {
    method: "POST",
    url: `/api/triggers/${ID}/resume`,
    service: "schedules",
    fn: "resumeTrigger",
    args: [ID],
    status: 200,
  },

  {
    method: "GET",
    url: `/api/bots/${BOT}/conversations`,
    service: "conversations",
    fn: "list",
    args: [BOT, {}],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/conversations`,
    service: "conversations",
    fn: "create",
    args: [BOT],
    // Phase 9: the bot's one conversation, not a new one.
    status: 200,
    body: {},
  },
  {
    method: "PATCH",
    url: `/api/conversations/${ID}`,
    service: "conversations",
    fn: "rename",
    args: [ID, body],
    status: 200,
    body,
  },
  {
    method: "DELETE",
    url: `/api/conversations/${ID}`,
    service: "conversations",
    fn: "remove",
    args: [ID],
    status: 204,
  },
  {
    method: "POST",
    url: `/api/conversations/${ID}/turns`,
    service: "conversations",
    fn: "addTurn",
    args: [ID, { text: "hi" }],
    status: 202,
    body: { text: "hi" },
  },
  {
    method: "POST",
    url: `/api/conversations/${ID}/fresh`,
    service: "conversations",
    fn: "startFresh",
    args: [ID],
    status: 200,
    body: {},
  },
  {
    method: "POST",
    url: `/api/conversations/${ID}/read`,
    service: "conversations",
    fn: "markRead",
    args: [ID],
    status: 204,
    body: {},
  },

  {
    method: "GET",
    url: "/api/queue",
    service: "runs",
    fn: "queue",
    args: [ME],
    status: 200,
  },
  {
    method: "GET",
    url: `/api/runs?botId=${BOT}&origin=timer&status=failed&limit=5`,
    service: "runs",
    fn: "list",
    args: [
      { botId: BOT, origin: "timer", status: "failed", limit: 5, userId: ME },
    ],
    status: 200,
  },
  {
    method: "GET",
    url: `/api/runs/${ID}`,
    service: "runs",
    fn: "get",
    args: [ID],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/runs/${ID}/cancel`,
    service: "runs",
    fn: "cancel",
    args: [ID],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/runs/${ID}/wrong`,
    service: "runs",
    fn: "markWrong",
    args: [ID, body],
    status: 201,
    body,
  },
  {
    method: "DELETE",
    url: `/api/wrong/${ID}`,
    service: "runs",
    fn: "removeWrong",
    args: [ID],
    status: 204,
  },

  {
    method: "GET",
    url: `/api/feed?botId=${BOT}&before=${OTHER}`,
    service: "outputs",
    fn: "feed",
    args: [{ botId: BOT, before: OTHER, userId: ME }],
    status: 200,
  },
  {
    method: "DELETE",
    url: `/api/feed/${ID}`,
    service: "outputs",
    fn: "removeFeedPost",
    args: [ID],
    status: 204,
  },
  {
    method: "GET",
    url: "/api/alerts?unread=true",
    service: "outputs",
    fn: "alerts",
    args: [{ unread: true, userId: ME }],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/alerts/${ID}/read`,
    service: "outputs",
    fn: "markAlertRead",
    args: [ID],
    status: 200,
  },
  {
    method: "DELETE",
    url: `/api/alerts/${ID}`,
    service: "outputs",
    fn: "removeAlert",
    args: [ID],
    status: 204,
  },

  {
    method: "GET",
    url: "/api/requests?state=proposed&kind=confirmation",
    service: "requests",
    fn: "list",
    args: [{ state: "proposed", kind: "confirmation", userId: ME }],
    status: 200,
  },
  {
    method: "GET",
    url: `/api/requests/${ID}`,
    service: "requests",
    fn: "get",
    args: [ID],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/requests/${ID}/confirm`,
    service: "requests",
    fn: "confirm",
    args: [ID],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/requests/${ID}/dismiss`,
    service: "requests",
    fn: "dismiss",
    args: [ID],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/requests/${ID}/retry`,
    service: "requests",
    fn: "retry",
    args: [ID],
    status: 200,
  },
  // Phase 6
  {
    method: "GET",
    url: `/api/views/${ID}`,
    service: "views",
    fn: "get",
    args: [ID],
    status: 200,
  },
  {
    method: "GET",
    url: `/api/bots/${BOT}/views?limit=5`,
    service: "views",
    fn: "listForBot",
    args: [BOT, { limit: 5 }],
    status: 200,
  },
  {
    method: "DELETE",
    url: `/api/views/${ID}`,
    service: "views",
    fn: "remove",
    args: [ID],
    status: 204,
  },
  {
    method: "GET",
    url: "/api/push/subscriptions",
    service: "push",
    fn: "list",
    args: [ME],
    status: 200,
  },
  {
    method: "POST",
    url: "/api/push/subscriptions",
    service: "push",
    fn: "subscribe",
    args: [body, ME],
    status: 201,
    body,
  },
  {
    method: "DELETE",
    url: `/api/push/subscriptions/${ID}`,
    service: "push",
    fn: "remove",
    args: [ID],
    status: 204,
  },
  {
    method: "POST",
    url: "/api/push/test",
    service: "push",
    fn: "test",
    args: [ME],
    status: 200,
  },
  // Phase 7
  {
    method: "GET",
    url: "/api/sandbox/config",
    service: "sandbox",
    fn: "config",
    args: [],
    status: 200,
  },
  {
    method: "GET",
    url: `/api/bots/${BOT}/sandbox`,
    service: "sandbox",
    fn: "get",
    args: [BOT],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/sandbox/view`,
    service: "sandbox",
    fn: "openView",
    args: [BOT],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/sandbox/stop`,
    service: "sandbox",
    fn: "stop",
    args: [BOT],
    status: 200,
  },
  {
    method: "DELETE",
    url: `/api/bots/${BOT}/sandbox/disk`,
    service: "sandbox",
    fn: "deleteDisk",
    args: [BOT],
    status: 204,
  },
  {
    method: "GET",
    url: `/api/bots/${BOT}/internal-access`,
    service: "sandbox",
    fn: "getInternalAccess",
    args: [BOT],
    status: 200,
  },
  {
    method: "PUT",
    url: `/api/bots/${BOT}/internal-access`,
    service: "sandbox",
    fn: "putInternalAccess",
    args: [BOT, body],
    status: 200,
    body,
  },
  // Phase 11 step 5: the registry.
  {
    method: "GET",
    url: "/api/registry",
    service: "registry",
    fn: "list",
    args: [VIEWER, false],
    status: 200,
  },
  {
    method: "GET",
    url: "/api/registry?all=true",
    service: "registry",
    fn: "list",
    args: [VIEWER, true],
    status: 200,
  },
  {
    method: "GET",
    url: `/api/registry/bots/${ID}`,
    service: "registry",
    fn: "get",
    args: [VIEWER, ID],
    status: 200,
  },
  {
    method: "GET",
    url: "/api/registry/chats?integration=freshrss",
    service: "registry",
    fn: "chats",
    args: [ME, "freshrss"],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/registry/versions/${ID}/install`,
    service: "registry",
    fn: "install",
    args: [VIEWER, ID, body],
    status: 201,
    body,
  },
  {
    method: "GET",
    url: `/api/bots/${BOT}/publish`,
    service: "registry",
    fn: "publishPreview",
    args: [BOT],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/publish`,
    service: "registry",
    fn: "publish",
    args: [VIEWER, BOT, body],
    status: 200,
    body,
  },
  {
    method: "GET",
    url: `/api/bots/${BOT}/update`,
    service: "registry",
    fn: "updatePreview",
    args: [BOT],
    status: 200,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/update`,
    service: "registry",
    fn: "update",
    args: [BOT, body],
    status: 200,
    body,
  },
  {
    method: "POST",
    url: `/api/bots/${BOT}/update/dismiss`,
    service: "registry",
    fn: "dismissUpdate",
    args: [BOT, body],
    status: 204,
    body,
  },
  {
    method: "PATCH",
    url: `/api/registry/versions/${ID}`,
    service: "registry",
    fn: "setDeprecated",
    args: [VIEWER, ID, body],
    status: 200,
    body,
  },
  {
    method: "POST",
    url: `/api/registry/bots/${ID}/unpublish`,
    service: "registry",
    fn: "unpublish",
    args: [VIEWER, ID],
    status: 204,
  },
  {
    method: "DELETE",
    url: `/api/registry/bots/${ID}`,
    service: "registry",
    fn: "removeBot",
    args: [VIEWER, ID],
    status: 204,
  },
  {
    method: "DELETE",
    url: `/api/registry/versions/${ID}`,
    service: "registry",
    fn: "removeVersion",
    args: [VIEWER, ID],
    status: 204,
  },
];

/** Drops keys whose value is undefined, as JSON would. */
function defined(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v ?? null)) as unknown;
}

function inject(
  app: ReturnType<typeof setup>["app"],
  c: Pick<Case, "method" | "url" | "body">,
  headers: Record<string, string>,
) {
  return app.inject({
    method: c.method,
    url: c.url,
    headers: {
      ...headers,
      ...(c.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(c.body !== undefined ? { payload: JSON.stringify(c.body) } : {}),
  });
}

describe("Phase 3 routes", () => {
  it.each(cases)(
    "$method $url calls $service.$fn and answers $status",
    async (c) => {
      const { app, services, cookie } = setup();
      const fn = services[c.service][c.fn];
      if (!fn) throw new Error(`no ${c.fn}`);
      fn.mockImplementation(async () =>
        c.status === 204 ? undefined : { ok: c.fn },
      );
      const res = await inject(app, c, { cookie: await cookie(), origin });
      expect(res.statusCode).toBe(c.status);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn.mock.calls[0]?.map(defined)).toEqual(c.args.map(defined));
      if (c.status === 204) expect(res.body).toBe("");
      else if (c.service === "runs" && c.fn === "get")
        // Phase 8: the record gains the run page's links.
        expect(res.json()).toEqual({
          ok: c.fn,
          traceUrl: null,
          logsUrl: null,
        });
      else expect(res.json()).toEqual({ ok: c.fn });
      await app.close();
    },
  );

  it.each(cases)("$method $url answers 401 with no session", async (c) => {
    const { app, services } = setup();
    const res = await inject(app, c, { origin });
    // State-changing routes are refused by the same-origin check first.
    expect(res.statusCode).toBe(c.method === "GET" ? 401 : 403);
    expect(services[c.service][c.fn]).not.toHaveBeenCalled();
    await app.close();
  });

  it.each(cases.filter((c) => c.method !== "GET"))(
    "$method $url is refused without the web UI's origin",
    async (c) => {
      const { app, services, cookie } = setup();
      const variants: Record<string, string>[] = [
        { cookie: await cookie() },
        { cookie: await cookie(), origin: "https://elsewhere.example.test" },
      ];
      for (const headers of variants) {
        const res = await inject(app, c, headers);
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({ error: "forbidden" });
      }
      expect(services[c.service][c.fn]).not.toHaveBeenCalled();
      await app.close();
    },
  );

  it("answers the push key, and 404 when push is off", async () => {
    const { app, services, cookie } = setup();
    const key = services.push["publicKey"];
    if (!key) throw new Error("no publicKey");
    key.mockImplementation((() => "BPubKey") as never);
    const headers = { cookie: await cookie(), origin };
    const res = await app.inject({
      method: "GET",
      url: "/api/push/key",
      headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ publicKey: "BPubKey" });
    key.mockImplementation((() => null) as never);
    const off = await app.inject({
      method: "GET",
      url: "/api/push/key",
      headers,
    });
    expect(off.statusCode).toBe(404);
    expect(off.json()).toEqual({ error: "not_found" });
    await app.close();
  });

  it("does not exist when the runs feature is off", async () => {
    const { app, cookie } = setup(false);
    const res = await app.inject({
      method: "GET",
      url: "/api/bots",
      headers: { cookie: await cookie() },
    });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});

describe("confirm, dismiss and retry take the id only", () => {
  it.each(["confirm", "dismiss", "retry"])(
    "%s ignores a body",
    async (action) => {
      const { app, services, cookie } = setup();
      const fn = services.requests[action];
      fn?.mockImplementation(async (id: string) => ({ requestId: id }));
      const res = await app.inject({
        method: "POST",
        url: `/api/requests/${ID}/${action}`,
        headers: {
          cookie: await cookie(),
          origin,
          "content-type": "application/json",
        },
        payload: JSON.stringify({ after: { schedule: "evil" }, id: OTHER }),
      });
      expect(res.statusCode).toBe(200);
      expect(fn?.mock.calls).toEqual([[ID]]);
      await app.close();
    },
  );

  it("passes a second confirm's 409 not_proposed on", async () => {
    const { app, services, cookie } = setup();
    services.requests["confirm"]
      ?.mockResolvedValueOnce({ requestId: ID, state: "done" })
      .mockRejectedValueOnce(new ServiceError("not_proposed"));
    const headers = { cookie: await cookie(), origin };
    const url = `/api/requests/${ID}/confirm`;
    expect(
      (await app.inject({ method: "POST", url, headers })).statusCode,
    ).toBe(200);
    const second = await app.inject({ method: "POST", url, headers });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "not_proposed" });
    await app.close();
  });

  it("answers 409 not_failed for a retry of a request that did not fail", async () => {
    const { app, services, cookie } = setup();
    services.requests["retry"]?.mockRejectedValue(
      new ServiceError("not_failed"),
    );
    const res = await app.inject({
      method: "POST",
      url: `/api/requests/${ID}/retry`,
      headers: { cookie: await cookie(), origin },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "not_failed" });
    await app.close();
  });
});

describe("errors and checks", () => {
  it("answers a service refusal with its code and field", async () => {
    const { app, services, cookie } = setup();
    services.bots["create"]?.mockRejectedValue(
      new ServiceError("bad_input", "name"),
    );
    services.conversations["addTurn"]?.mockRejectedValue(
      new ServiceError("busy"),
    );
    const headers = {
      cookie: await cookie(),
      origin,
      "content-type": "application/json",
    };
    const bad = await app.inject({
      method: "POST",
      url: "/api/bots",
      headers,
      payload: "{}",
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: "bad_input", field: "name" });
    const busy = await app.inject({
      method: "POST",
      url: `/api/conversations/${ID}/turns`,
      headers,
      payload: JSON.stringify({ text: "again" }),
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: "busy" });
    await app.close();
  });

  it("answers 404 for an id that is not a UUID, without calling the service", async () => {
    const { app, services, cookie } = setup();
    const res = await app.inject({
      method: "GET",
      url: "/api/runs/not-a-uuid",
      headers: { cookie: await cookie() },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
    expect(services.runs["get"]).not.toHaveBeenCalled();
    await app.close();
  });

  it("checks list queries", async () => {
    const { app, services, cookie } = setup();
    const headers = { cookie: await cookie() };
    for (const [url, field] of [
      ["/api/feed?limit=500", "limit"],
      ["/api/feed?limit=0", "limit"],
      ["/api/feed?botId=x", "botId"],
      ["/api/alerts?unread=maybe", "unread"],
      ["/api/runs?origin=cron", "origin"],
      ["/api/requests?state=open", "state"],
      [`/api/conversations/${ID}?beforeSeq=-1`, "beforeSeq"],
    ] as const) {
      const res = await app.inject({ method: "GET", url, headers });
      expect(res.statusCode, url).toBe(400);
      expect(res.json(), url).toEqual({ error: "bad_input", field });
    }
    expect(services.outputs["feed"]).not.toHaveBeenCalled();
    await app.close();
  });

  it("answers 500 internal for an unexpected failure, logging no message text", async () => {
    const lines: string[] = [];
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      });
    try {
      const { app, services, cookie } = setup();
      services.outputs["feed"]?.mockRejectedValue(
        new Error("secret-message-text"),
      );
      const res = await app.inject({
        method: "GET",
        url: "/api/feed",
        headers: { cookie: await cookie() },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: "internal" });
      await app.close();
    } finally {
      spy.mockRestore();
    }
    expect(lines.join("")).not.toContain("secret-message-text");
  });
});

describe("GET /api/conversations/{id}", () => {
  const view = (waiting: number, firstSeq: number) => ({
    conversation: {
      id: ID,
      botId: BOT,
      title: null,
      createdAt: "2026-11-18T06:00:00+07:00",
      lastTurnAt: null,
      waiting,
      offerNew: false,
    },
    turns: [
      {
        id: OTHER,
        seq: firstSeq,
        role: "owner",
        text: "hello",
        requestId: null,
        runId: null,
        createdAt: "2026-11-18T06:00:00+07:00",
      },
    ],
    cards: {},
  });

  it("adds the conversation's active run and whether older turns exist", async () => {
    const { app, services, cookie } = setup();
    services.conversations["get"]?.mockResolvedValue(view(1, 101));
    services.runs["list"]?.mockImplementation(async (f: { status: string }) =>
      f.status === "queued"
        ? [
            { id: OTHER, conversationId: BOT, status: "queued" },
            { id: ID, conversationId: ID, status: "queued" },
          ]
        : [],
    );
    const res = await app.inject({
      method: "GET",
      url: `/api/conversations/${ID}`,
      headers: { cookie: await cookie() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      activeRun: { runId: ID, status: "queued" },
      hasOlder: true,
    });
    expect(services.conversations["get"]?.mock.calls[0]).toEqual([
      ID,
      { beforeSeq: undefined, limit: 100 },
    ]);
    expect(services.runs["list"]).toHaveBeenCalledWith(
      expect.objectContaining({ botId: BOT, origin: "owner" }),
    );
    await app.close();
  });

  it("looks for no run when nothing is waiting", async () => {
    const { app, services, cookie } = setup();
    services.conversations["get"]?.mockResolvedValue(view(0, 1));
    const res = await app.inject({
      method: "GET",
      url: `/api/conversations/${ID}?beforeSeq=50&limit=10`,
      headers: { cookie: await cookie() },
    });
    expect(res.json()).toMatchObject({ activeRun: null, hasOlder: false });
    expect(services.conversations["get"]?.mock.calls[0]).toEqual([
      ID,
      { beforeSeq: 50, limit: 10 },
    ]);
    expect(services.runs["list"]).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("GET /api/runs/{id}/events", () => {
  async function* events(list: RunEvent[]): AsyncIterable<RunEvent> {
    for (const e of list) yield e;
  }

  it("streams the run's events and ends after done", async () => {
    const { app, services, cookie } = setup();
    services.runs["events"]?.mockImplementation(() =>
      events([
        { type: "status", status: "queued" },
        { type: "status", status: "running" },
        { type: "text", text: "Hel" },
        { type: "text", text: "lo\nthere" },
        { type: "tool", tool: "timer_create", outcome: "ok" },
        { type: "card", requestId: ID },
        { type: "status", status: "succeeded" },
        { type: "done" },
        { type: "text", text: "never sent" },
      ]),
    );
    const res = await app.inject({
      method: "GET",
      url: `/api/runs/${ID}/events`,
      headers: { cookie: await cookie() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toBe(
      [
        'event: status\ndata: {"status":"queued"}\n\n',
        'event: status\ndata: {"status":"running"}\n\n',
        'event: text\ndata: {"text":"Hel"}\n\n',
        'event: text\ndata: {"text":"lo\\nthere"}\n\n',
        'event: tool\ndata: {"tool":"timer_create","outcome":"ok"}\n\n',
        `event: card\ndata: {"requestId":"${ID}"}\n\n`,
        'event: status\ndata: {"status":"succeeded"}\n\n',
        'event: done\ndata: {"status":"succeeded"}\n\n',
      ].join(""),
    );
    expect(services.runs["events"]?.mock.calls[0]?.[0]).toBe(ID);
    await app.close();
  });

  it("answers JSON 404 for an unknown run and 401 with no session", async () => {
    const { app, services, cookie } = setup();
    services.runs["events"]?.mockImplementation(() => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => notFound(),
      }),
    }));
    const res = await app.inject({
      method: "GET",
      url: `/api/runs/${ID}/events`,
      headers: { cookie: await cookie() },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "not_found" });
    const anon = await app.inject({
      method: "GET",
      url: `/api/runs/${ID}/events`,
    });
    expect(anon.statusCode).toBe(401);
    await app.close();
  });

  it("frames one event per data line", () => {
    expect(sseFrame({ type: "done" }, null)).toBe(
      'event: done\ndata: {"status":null}\n\n',
    );
    expect(sseFrame({ type: "text", text: "a\r\nb" }, "running")).not.toMatch(
      /data: .*\n.+\n\n$/,
    );
  });
});

describe("GET /api/runs/{id} links (Phase 8)", () => {
  const TRACE = "0af7651916cd43dd8448eb211c80319c";

  it("fills both templates with the URL-encoded trace id", async () => {
    const { app, services, cookie } = setup(true, {
      trace: "https://grafana.example.test/trace/{traceId}",
      logs: "https://grafana.example.test/explore?left={traceId}&again={traceId}",
    });
    services.runs.get?.mockImplementation(async () => ({
      id: ID,
      traceId: TRACE,
    }));
    const res = await app.inject({
      method: "GET",
      url: `/api/runs/${ID}`,
      headers: { cookie: await cookie() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      traceId: TRACE,
      traceUrl: `https://grafana.example.test/trace/${TRACE}`,
      logsUrl: `https://grafana.example.test/explore?left=${TRACE}&again=${TRACE}`,
    });
    await app.close();
  });

  it("is null with a template unset or no trace id", async () => {
    const { app, services, cookie } = setup(true, {
      trace: "https://grafana.example.test/trace/{traceId}",
    });
    services.runs.get?.mockImplementation(async () => ({
      id: ID,
      traceId: null,
    }));
    const res = await app.inject({
      method: "GET",
      url: `/api/runs/${ID}`,
      headers: { cookie: await cookie() },
    });
    expect(res.json()).toMatchObject({ traceUrl: null, logsUrl: null });
    await app.close();
  });

  it("URL-encodes the id", () => {
    expect(runLink("https://x.example.test/{traceId}", "a b/c")).toBe(
      "https://x.example.test/a%20b%2Fc",
    );
    expect(runLink(undefined, TRACE)).toBeNull();
  });
});
