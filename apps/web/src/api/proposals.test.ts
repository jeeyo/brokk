// The proposal calls send only the id: in the path, with no body.

import { describe, expect, it } from "vitest";
import { ApiError } from "./client";
import { createProposalApi, inFlight } from "./proposals";

const ID = "22222222-2222-4222-8222-222222222222";

describe("proposal api", () => {
  it("approves, dismisses and retries with the id in the path and no body", async () => {
    const seen: { url: string; init: RequestInit | undefined }[] = [];
    const api = createProposalApi(async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ requestId: ID }), { status: 200 });
    });
    await api.approve(ID);
    await api.dismiss(ID);
    await api.retry(ID);
    expect(seen.map((s) => [s.init?.method, s.url])).toEqual([
      ["POST", `/api/proposals/${ID}/approve`],
      ["POST", `/api/proposals/${ID}/dismiss`],
      ["POST", `/api/proposals/${ID}/retry`],
    ]);
    for (const s of seen) {
      expect(s.init?.body).toBeUndefined();
      expect(s.init?.headers).toEqual({ Accept: "application/json" });
    }
  });

  it("lists with a query and reads the collections; errors carry their code", async () => {
    const urls: string[] = [];
    const api = createProposalApi(async (url) => {
      urls.push(url);
      if (url.includes("collections"))
        return new Response(JSON.stringify({ error: "unavailable" }), {
          status: 503,
        });
      return new Response("[]", { status: 200 });
    });
    await api.proposals({ state: "proposed", limit: 200 });
    expect(urls[0]).toBe("/api/proposals?state=proposed&limit=200");
    await expect(api.collections()).rejects.toMatchObject({
      status: 503,
      code: "unavailable",
    });
    await expect(api.collections()).rejects.toBeInstanceOf(ApiError);
  });

  it("polls only approved and executing cards", () => {
    expect(inFlight({ state: "approved" })).toBe(true);
    expect(inFlight({ state: "executing" })).toBe(true);
    expect(inFlight({ state: "done" })).toBe(false);
    expect(inFlight({ state: "proposed" })).toBe(false);
  });
});
