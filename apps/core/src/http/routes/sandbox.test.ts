// The Phase 7 routes against a double of the sandbox service: the screen
// upgrade's checks before upgrading (path, method, Origin, session, the
// service's own check), the upgrade itself with the "binary" subprotocol,
// and the error answers of the JSON routes. The relay behind openScreen is
// lane A's and is tested there.

import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { OidcLogin } from "../../auth/oidc.js";
import {
  MemorySessionStore,
  SESSION_COOKIE,
  Sessions,
  sign,
} from "../../auth/session.js";
import { ServiceError, type Services } from "../../services.js";
import { testConfig } from "../../test-support.js";
import { buildServer } from "../server.js";
import { decideScreen, screenBotId } from "./sandbox.js";

const BOT = "11111111-1111-4111-8111-111111111111";
const origin = testConfig.publicOrigin;

function sandboxDouble() {
  return {
    config: vi.fn(() => ({
      enabled: true,
      internalDomain: "example.test",
      idleMinutes: 10,
    })),
    get: vi.fn(),
    openView: vi.fn(),
    stop: vi.fn(),
    deleteDisk: vi.fn(),
    getInternalAccess: vi.fn(),
    putInternalAccess: vi.fn(),
    checkScreen: vi.fn(async () => undefined),
    openScreen: vi.fn(async (_botId: string, ws: WebSocket) => {
      await new Promise<void>((resolve) => {
        ws.on("message", (data) => ws.send(data, { binary: true }));
        ws.on("close", () => resolve());
      });
    }),
  };
}

function setup() {
  const store = new MemorySessionStore();
  const sessions = new Sessions(testConfig.sessionKey, store);
  const sandbox = sandboxDouble();
  // Only the sandbox service is called in these tests.
  const services = {
    sandbox,
    owners: { of: async () => "00000000-0000-4000-8000-000000000001" },
  } as unknown as Services;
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
  return { app, sessions, sandbox, cookie };
}

const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()?.close();
});

describe("screenBotId", () => {
  it("takes the bot id from the screen address only", () => {
    expect(screenBotId(`/api/bots/${BOT}/sandbox/screen`)).toBe(BOT);
    expect(
      screenBotId(`/api/bots/${BOT.toUpperCase()}/sandbox/screen?x=1`),
    ).toBe(BOT);
    expect(screenBotId(`/api/bots/${BOT}/sandbox/screen/`)).toBeUndefined();
    expect(screenBotId("/api/bots/not-a-uuid/sandbox/screen")).toBeUndefined();
    expect(screenBotId("/api/runs/x/events")).toBeUndefined();
    expect(screenBotId(undefined)).toBeUndefined();
  });
});

describe("decideScreen", () => {
  it("refuses another origin and a missing session with 403, before the service", async () => {
    const { sessions, sandbox, cookie } = setup();
    const deps = {
      publicOrigin: origin,
      sessions,
      services: {
        sandbox,
        owners: { of: async () => "00000000-0000-4000-8000-000000000001" },
      } as unknown as Services,
    };
    const url = `/api/bots/${BOT}/sandbox/screen`;
    const c = await cookie();
    for (const headers of [
      { cookie: c },
      { cookie: c, origin: "https://elsewhere.example.test" },
      { origin },
      { origin, cookie: `${SESSION_COOKIE}=forged.value` },
    ]) {
      expect(await decideScreen({ url, method: "GET", headers }, deps)).toEqual(
        { status: 403 },
      );
    }
    expect(sandbox.checkScreen).not.toHaveBeenCalled();
  });

  it("answers the service's refusals as 404 and 409, and allows the owner", async () => {
    const { sessions, sandbox, cookie } = setup();
    const deps = {
      publicOrigin: origin,
      sessions,
      services: {
        sandbox,
        owners: { of: async () => "00000000-0000-4000-8000-000000000001" },
      } as unknown as Services,
    };
    const req = {
      url: `/api/bots/${BOT}/sandbox/screen`,
      method: "GET",
      headers: { cookie: await cookie(), origin },
    };
    sandbox.checkScreen.mockRejectedValueOnce(new ServiceError("not_found"));
    expect(await decideScreen(req, deps)).toEqual({ status: 404 });
    sandbox.checkScreen.mockRejectedValueOnce(new ServiceError("conflict"));
    expect(await decideScreen(req, deps)).toEqual({ status: 409 });
    sandbox.checkScreen.mockRejectedValueOnce(
      new ServiceError("sandbox_disabled"),
    );
    expect(await decideScreen(req, deps)).toEqual({ status: 409 });
    expect(await decideScreen(req, deps)).toEqual({ status: 101, botId: BOT });
    expect(await decideScreen({ ...req, method: "POST" }, deps)).toEqual({
      status: 405,
    });
    expect(await decideScreen({ ...req, url: "/api/other" }, deps)).toEqual({
      status: 404,
    });
  });
});

describe("JSON routes", () => {
  it("answers sandbox_disabled with 409 and bad_input with its field", async () => {
    const { app, sandbox, cookie } = setup();
    apps.push(app);
    const c = await cookie();
    sandbox.openView.mockRejectedValue(new ServiceError("sandbox_disabled"));
    const view = await app.inject({
      method: "POST",
      url: `/api/bots/${BOT}/sandbox/view`,
      headers: { cookie: c, origin },
    });
    expect(view.statusCode).toBe(409);
    expect(view.json()).toEqual({ error: "sandbox_disabled" });
    sandbox.putInternalAccess.mockRejectedValue(
      new ServiceError("bad_input", "hostnames"),
    );
    const put = await app.inject({
      method: "PUT",
      url: `/api/bots/${BOT}/internal-access`,
      headers: { cookie: c, origin, "content-type": "application/json" },
      payload: JSON.stringify({ hostnames: ["*.example.test"] }),
    });
    expect(put.statusCode).toBe(400);
    expect(put.json()).toEqual({ error: "bad_input", field: "hostnames" });
  });

  it("answers the VNC password with Cache-Control: no-store", async () => {
    const { app, sandbox, cookie } = setup();
    apps.push(app);
    sandbox.openView.mockResolvedValue({
      status: "ready",
      vncPassword: "pw-test",
    });
    const res = await app.inject({
      method: "POST",
      url: `/api/bots/${BOT}/sandbox/view`,
      headers: { cookie: await cookie(), origin },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ status: "ready", vncPassword: "pw-test" });
  });
});

// These open a local port (127.0.0.1, any free one).
describe("the screen upgrade on a listening server", () => {
  async function listen() {
    const s = setup();
    apps.push(s.app);
    await s.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (s.app.server.address() as AddressInfo).port;
    return { ...s, port };
  }

  function upgradeStatus(
    port: number,
    headers: Record<string, string>,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = request({
        host: "127.0.0.1",
        port,
        path: `/api/bots/${BOT}/sandbox/screen`,
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key":
            Buffer.from("0123456789abcdef").toString("base64"),
          "sec-websocket-protocol": "binary",
          ...headers,
        },
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 101);
      });
      req.on("error", reject);
      req.end();
    });
  }

  it("refuses another origin or no session with 403 before upgrading", async () => {
    const { port, sandbox, cookie } = await listen();
    expect(
      await upgradeStatus(port, {
        origin: "https://elsewhere.example.test",
        cookie: await cookie(),
      }),
    ).toBe(403);
    expect(await upgradeStatus(port, { origin })).toBe(403);
    expect(sandbox.openScreen).not.toHaveBeenCalled();
  });

  it("answers 409 when the sandbox is not ready", async () => {
    const { port, sandbox, cookie } = await listen();
    sandbox.checkScreen.mockRejectedValueOnce(new ServiceError("conflict"));
    expect(await upgradeStatus(port, { origin, cookie: await cookie() })).toBe(
      409,
    );
    expect(sandbox.openScreen).not.toHaveBeenCalled();
  });

  it("upgrades the owner with the binary subprotocol and hands the socket to openScreen", async () => {
    const { port, sandbox, cookie } = await listen();
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/bots/${BOT}/sandbox/screen`,
      ["binary"],
      {
        headers: { origin, cookie: await cookie() },
      },
    );
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    expect(ws.protocol).toBe("binary");
    const echoed = new Promise<Buffer>((resolve) =>
      ws.once("message", (d) => resolve(d as Buffer)),
    );
    ws.send(Buffer.from([1, 2, 3]));
    expect([...(await echoed)]).toEqual([1, 2, 3]);
    expect(sandbox.openScreen).toHaveBeenCalledTimes(1);
    expect(sandbox.openScreen.mock.calls[0]?.[0]).toBe(BOT);
    const closed = new Promise<void>((resolve) =>
      ws.once("close", () => resolve()),
    );
    ws.close();
    await closed;
  });
});
