// Web search and web fetch (Phase 7 addendum, "Tools"), run in the bot's
// sandbox browser through the sandbox's helper. They answer
// `sandbox_not_ready` while the sandbox starts or remote view is open.
//
// With a Tavily key, web_search asks Tavily instead (tavily.ts) and needs no
// sandbox. Without one the search page is read like any other: brokk parses
// no search engine's layout.

import { callSandbox, cut } from "../sandbox/tool-call.js";
import { tavilySearch } from "./tavily.js";
import { ToolError, type ToolCall, type ToolDef } from "./types.js";

export const QUERY_MAX = 500;
export const URL_MAX = 2000;
export const LINKS_MAX = 50;
export const LINK_TEXT_MAX = 200;
export const TITLE_MAX = 300;
/** The text of one Tavily result: normally up to three 500-character pieces. */
export const RESULT_TEXT_MAX = 3000;
/** domcontentloaded, then up to 5 more seconds for a quiet network. */
export const SETTLE_SECONDS = 5;
/** Added to the page time for the call to reach the sandbox and back. */
export const EXEC_MARGIN_SECONDS = 15;

export interface PageResult {
  url: string;
  status: number | null;
  title: string;
  text: string;
  links: { text: string; href: string }[];
}

function pageOf(r: Record<string, unknown>, maxChars: number): PageResult {
  const links = Array.isArray(r["links"]) ? r["links"] : [];
  return {
    url: cut(r["url"], URL_MAX),
    status: typeof r["status"] === "number" ? r["status"] : null,
    title: cut(r["title"], TITLE_MAX),
    text: cut(r["text"], maxChars),
    links: links.slice(0, LINKS_MAX).flatMap((l: unknown) => {
      if (!l || typeof l !== "object") return [];
      const o = l as Record<string, unknown>;
      return [
        { text: cut(o["text"], LINK_TEXT_MAX), href: cut(o["href"], URL_MAX) },
      ];
    }),
  };
}

/**
 * Loopback names and addresses. Inside the sandbox pod they reach the
 * browser's own DevTools port and the split proxy, so a page is never
 * loaded from them. The URL parser has already turned other spellings of
 * 127.0.0.1 (2130706433, 0x7f.1) into dotted form.
 */
export function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "[::1]" ||
    h === "[::]" ||
    h === "0.0.0.0" ||
    /^127\.\d+\.\d+\.\d+$/.test(h) ||
    /^\[::ffff:(127\.|7f)/.test(h)
  );
}

export function checkUrl(v: unknown): string {
  if (typeof v !== "string" || v.length < 1 || v.length > URL_MAX)
    throw new ToolError("bad_input", "url");
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ToolError("bad_url");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw new ToolError("bad_url");
  if (isLoopback(u.hostname)) throw new ToolError("bad_url");
  return v;
}

async function load(url: string, call: ToolCall): Promise<PageResult> {
  const m = call.ctx.sandbox;
  if (!m) throw new ToolError("not_granted");
  const cfg = m.config;
  const r = await callSandbox(
    call,
    "fetch",
    {
      url,
      maxChars: cfg.pageMaxChars,
      navTimeoutSeconds: cfg.navTimeoutSeconds,
      settleSeconds: SETTLE_SECONDS,
      linksMax: LINKS_MAX,
      linkTextMax: LINK_TEXT_MAX,
      urlMax: URL_MAX,
      titleMax: TITLE_MAX,
    },
    (cfg.navTimeoutSeconds + SETTLE_SECONDS + EXEC_MARGIN_SECONDS) * 1000,
  );
  return pageOf(r, cfg.pageMaxChars);
}

function only(args: Record<string, unknown>, keys: string[]): void {
  for (const k of Object.keys(args))
    if (!keys.includes(k)) throw new ToolError("bad_input", k);
}

export const webSearch: ToolDef = {
  name: "web_search",
  description:
    "Search the web. Returns the results' titles, addresses and text, or the search page itself with its first links. May answer sandbox_not_ready while your sandbox starts; then stop, the run is started again when it is ready.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: QUERY_MAX },
    },
    required: ["query"],
    additionalProperties: false,
  },
  toolGrant: "browser",
  outsideTransaction: true,
  async run(args, call) {
    only(args, ["query"]);
    const q = args["query"];
    if (typeof q !== "string" || q.trim().length < 1 || q.length > QUERY_MAX)
      throw new ToolError("bad_input", "query");
    const m = call.ctx.sandbox;
    if (!m) throw new ToolError("not_granted");
    const { tavilyApiKey, searchUrl } = m.config;
    if (tavilyApiKey) {
      const results = await tavilySearch(tavilyApiKey, q);
      return {
        items: results.map((r) => ({
          title: cut(r.title, TITLE_MAX),
          url: cut(r.url, URL_MAX),
          text: cut(r.text, RESULT_TEXT_MAX),
        })),
      };
    }
    const page = await load(
      searchUrl.replace("{q}", encodeURIComponent(q)),
      call,
    );
    // An engine that takes the browser for a bot answers with a challenge
    // instead of results (DuckDuckGo: 202), which is no search.
    if (page.status !== null && page.status !== 200)
      throw new ToolError("search_unavailable");
    return { items: [page] };
  },
};

export const webFetch: ToolDef = {
  name: "web_fetch",
  description:
    "Load a web page (http or https) in your sandbox browser. Returns the final address after redirects, the status, title, visible text and first links. Answers sandbox_not_ready while the sandbox starts; then stop, the run is started again when it is ready.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 1, maxLength: URL_MAX },
    },
    required: ["url"],
    additionalProperties: false,
  },
  toolGrant: "browser",
  outsideTransaction: true,
  async run(args, call) {
    only(args, ["url"]);
    return { items: [await load(checkUrl(args["url"]), call)] };
  },
};
