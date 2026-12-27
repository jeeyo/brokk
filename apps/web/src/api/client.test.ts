import { describe, expect, it } from "vitest";
import {
  ApiError,
  UnauthorizedError,
  createApiClient,
  type Fetch,
} from "./client";

function fakeFetch(status: number, body: unknown): Fetch {
  return async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
}

describe("api client", () => {
  it("returns the display name from /api/me", async () => {
    const api = createApiClient(fakeFetch(200, { displayName: "Owner" }));
    await expect(api.me()).resolves.toEqual({
      displayName: "Owner",
      role: "user",
    });
  });

  it("returns the admin role from /api/me (Phase 11)", async () => {
    const api = createApiClient(
      fakeFetch(200, { displayName: "Owner", role: "admin" }),
    );
    await expect(api.me()).resolves.toMatchObject({ role: "admin" });
  });

  it("throws UnauthorizedError on 401", async () => {
    const api = createApiClient(fakeFetch(401, { error: "unauthorized" }));
    await expect(api.me()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("throws ApiError on other failures", async () => {
    const api = createApiClient(fakeFetch(500, {}));
    await expect(api.me()).rejects.toBeInstanceOf(ApiError);
  });

  it("reads the integrations list", async () => {
    const list = [
      {
        name: "line",
        capabilities: ["events", "read"],
        connection: "never_connected",
        disconnectedSince: null,
        lastHeartbeatAt: null,
        service: "needs_login",
        periods: [],
      },
    ];
    const api = createApiClient(fakeFetch(200, { integrations: list }));
    await expect(api.integrations()).resolves.toEqual(list);
  });

  it("posts the login start with a JSON body and keeps the error code", async () => {
    const calls: { path: string; init?: RequestInit }[] = [];
    const api = createApiClient(async (path, init) => {
      calls.push({ path, ...(init ? { init } : {}) });
      return new Response(JSON.stringify({ error: "already_logged_in" }), {
        status: 409,
        headers: { "content-type": "application/json" },
      });
    });
    const err = await api.lineLoginStart(false).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect((err as ApiError).code).toBe("already_logged_in");
    expect(calls[0]?.path).toBe("/api/integrations/line/login");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ replace: false }));
  });

  it("reads the login state", async () => {
    const api = createApiClient(
      fakeFetch(200, { state: "pin", pin: "123456", startedAt: "x" }),
    );
    await expect(api.lineLoginState()).resolves.toMatchObject({
      state: "pin",
      pin: "123456",
    });
  });
});
