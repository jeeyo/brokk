import { describe, expect, it } from "vitest";
import { createApiClient, type Fetch } from "./api/client";
import { query } from "./api/phase3";
import { parseEventData } from "./api/stream";
import {
  addTime,
  formatSeconds,
  parseChatIds,
  runsAhead,
  scheduleProblem,
  toggleDay,
} from "./format";
import { movedTo, routeFor } from "./pages";

describe("routes", () => {
  it("matches the navigation pages and detail pages", () => {
    expect(routeFor("/feed")?.name).toBe("feed");
    expect(routeFor("/bots/")?.name).toBe("bots");
    const bot = routeFor("/bots/0b1c2d3e-0000-4000-8000-000000000001");
    expect(bot).toMatchObject({ name: "bot", id: expect.any(String) });
    expect(bot?.section.path).toBe("/bots");
    expect(routeFor("/conversations/abc")?.name).toBe("conversation");
    expect(routeFor("/runs/abc")?.title).toBe("Run");
    expect(routeFor("/runs/a/b")).toBeUndefined();
    expect(routeFor("/nowhere")).toBeUndefined();
    const memory = routeFor(
      "/bots/0b1c2d3e-0000-4000-8000-000000000001/memory",
    );
    expect(memory?.name).toBe("memory");
    expect(memory?.title).toBe("Memory");
    expect(memory?.section.path).toBe("/bots");
    expect(memory?.id).toBe("0b1c2d3e-0000-4000-8000-000000000001");
    // Proposals are part of Requests; the old address leads there.
    expect(movedTo("/proposals")).toBe("/requests");
    expect(movedTo("/requests")).toBeUndefined();
  });
});

describe("request calls", () => {
  function recording(): { fetch: Fetch; calls: [string, RequestInit][] } {
    const calls: [string, RequestInit][] = [];
    return {
      calls,
      fetch: async (input, init) => {
        calls.push([input, init ?? {}]);
        return new Response(JSON.stringify({ requestId: "r1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    };
  }

  it("Confirm, Dismiss and Retry send only the id, with no body", async () => {
    const r = recording();
    const api = createApiClient(r.fetch);
    await api.confirmRequest("r1");
    await api.dismissRequest("r1");
    await api.retryRequest("r 1");
    expect(r.calls.map(([u, i]) => [i.method, u, i.body])).toEqual([
      ["POST", "/api/requests/r1/confirm", undefined],
      ["POST", "/api/requests/r1/dismiss", undefined],
      ["POST", "/api/requests/r%201/retry", undefined],
    ]);
  });

  it("marks wrong with the target and an optional note", async () => {
    const r = recording();
    const api = createApiClient(r.fetch);
    await api.markWrong("run1", "feed_post", "p1");
    await api.markWrong("run1", "alert", "a1", "not cancelled");
    expect(r.calls.map(([, i]) => JSON.parse(String(i.body)))).toEqual([
      { targetKind: "feed_post", targetId: "p1" },
      { targetKind: "alert", targetId: "a1", note: "not cancelled" },
    ]);
  });

  it("builds list queries from defined values", () => {
    expect(query({ botId: "b", before: undefined, limit: 50 })).toBe(
      "?botId=b&limit=50",
    );
    expect(query({})).toBe("");
  });

  it("carries the error field of a bad_input answer", async () => {
    const api = createApiClient(
      async () =>
        new Response(JSON.stringify({ error: "bad_input", field: "name" }), {
          status: 400,
        }),
    );
    await expect(api.createBot("x", "")).rejects.toMatchObject({
      code: "bad_input",
      field: "name",
    });
  });
});

describe("schedule editing", () => {
  it("adds times sorted and distinct", () => {
    expect(addTime(["12:00"], "06:00")).toEqual(["06:00", "12:00"]);
    expect(addTime(["06:00"], "06:00")).toEqual(["06:00"]);
    expect(addTime(["06:00"], "25:00")).toEqual(["06:00"]);
  });

  it("treats no days or all days as every day", () => {
    expect(toggleDay(null, "mon")).toEqual([
      "tue",
      "wed",
      "thu",
      "fri",
      "sat",
      "sun",
    ]);
    expect(toggleDay(["mon"], "mon")).toBeNull();
    expect(
      toggleDay(["tue", "wed", "thu", "fri", "sat", "sun"], "mon"),
    ).toBeNull();
  });

  it("finds problems", () => {
    expect(scheduleProblem({ times: [], days: null })).toBeDefined();
    expect(scheduleProblem({ times: ["06:00"], days: null })).toBeUndefined();
  });

  it("parses chat ids and periods", () => {
    expect(parseChatIds(" c1,\nc2 c1 ")).toEqual(["c1", "c2"]);
    expect(parseChatIds("  ")).toBeNull();
    expect(formatSeconds(300)).toBe("5 min");
    expect(formatSeconds(0)).toBe("at once");
  });
});

describe("queue position", () => {
  it("counts the running run and those ahead", () => {
    const q = {
      running: { runId: "x" },
      queued: [{ runId: "a" }, { runId: "b" }, { runId: "c" }],
    };
    expect(runsAhead(q, "b")).toBe(2);
    expect(runsAhead({ running: null, queued: [{ runId: "a" }] }, "a")).toBe(0);
  });
});

describe("run events", () => {
  it("parses JSON object data only", () => {
    expect(parseEventData('{"text":"hi"}')).toEqual({ text: "hi" });
    expect(parseEventData("nope")).toBeUndefined();
    expect(parseEventData("3")).toBeUndefined();
  });
});
