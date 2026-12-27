// web_search: through Tavily with a key, else the search page in the
// sandbox's browser.

import { afterEach, describe, expect, it, vi } from "vitest";
import { webSearch } from "./browser.js";
import type { ToolCall, ToolError } from "./types.js";

const KEY = "tvly-test";

/** A bot whose sandbox answers a page load with `page`; none is ready without one. */
function call(tavilyApiKey: string | undefined, page?: object) {
  const exec = vi.fn(async () => ({
    stdout: JSON.stringify(page),
    timedOut: false,
  }));
  const sandbox = {
    config: {
      tavilyApiKey,
      searchUrl: "https://search.example.test/?q={q}",
      pageMaxChars: 1000,
      navTimeoutSeconds: 30,
    },
    target: async () => ({
      ready: page !== undefined,
      inView: true,
      backendId: "x",
    }),
    beginUse() {},
    endUse() {},
    touch: async () => {},
    exec,
  };
  return {
    run: { botId: "b", runId: "r" },
    ctx: { sandbox, sql: undefined, bus: { markSandboxWait() {} } },
  } as unknown as ToolCall;
}

function tavily(answer: Response | Error) {
  const f = vi.fn(async (_url: string, _init: RequestInit) => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  vi.stubGlobal("fetch", f);
  return f;
}

const codeOf = (c: ToolCall) =>
  webSearch.run({ query: "q" }, c).then(
    () => "ok",
    (e: unknown) => (e as ToolError).text,
  );

afterEach(() => vi.unstubAllGlobals());

describe("web_search with a Tavily key", () => {
  it("asks Tavily and needs no sandbox", async () => {
    const f = tavily(
      Response.json({
        results: [
          {
            title: "ตลาดล่าง",
            url: "https://a.example/",
            content: "x".repeat(4000),
            score: 1,
          },
          { title: "no address", content: "y" },
          { title: "script", url: "javascript:alert(1)", content: "z" },
        ],
      }),
    );
    const out = await webSearch.run({ query: "ตลาดล่าง meaning" }, call(KEY));
    expect(out.items).toEqual([
      {
        title: "ตลาดล่าง",
        url: "https://a.example/",
        text: `${"x".repeat(3000)}[cut]`,
      },
    ]);
    const [url, init] = f.mock.calls[0] ?? ["", {}];
    expect(url).toBe("https://api.tavily.com/search");
    expect(init.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    // One credit a search.
    expect(JSON.parse(init.body as string)).toEqual({
      query: "ตลาดล่าง meaning",
      search_depth: "basic",
      max_results: 8,
    });
  });

  it.each([
    [400, "bad_input:query"],
    [401, "search_unavailable"],
    [429, "search_limit"],
    [432, "search_limit"],
    [433, "search_limit"],
    [500, "search_unavailable"],
  ])("answers %i as %s", async (status, code) => {
    tavily(Response.json({ detail: { error: "no" } }, { status }));
    expect(await codeOf(call(KEY))).toBe(code);
  });

  it("tells a slow answer from an unreachable or unreadable one", async () => {
    tavily(new DOMException("", "TimeoutError"));
    expect(await codeOf(call(KEY))).toBe("timeout");
    tavily(new TypeError("fetch failed"));
    expect(await codeOf(call(KEY))).toBe("search_unavailable");
    tavily(new Response("<html>"));
    expect(await codeOf(call(KEY))).toBe("search_unavailable");
    tavily(Response.json({}));
    expect(await codeOf(call(KEY))).toBe("search_unavailable");
  });
});

describe("web_search without a key", () => {
  it("still waits for the sandbox, and asks nobody else", async () => {
    const f = tavily(Response.json({ results: [] }));
    expect(await codeOf(call(undefined))).toBe("sandbox_not_ready");
    expect(f).not.toHaveBeenCalled();
  });

  it("gives the search page, but not a challenge in its place", async () => {
    const page = { url: "https://search.example.test/", title: "t", text: "x" };
    expect(await codeOf(call(undefined, { ...page, status: 200 }))).toBe("ok");
    expect(await codeOf(call(undefined, { ...page, status: 202 }))).toBe(
      "search_unavailable",
    );
  });
});
