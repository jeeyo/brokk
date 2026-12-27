// Web search through Tavily's search API, called by brokk-core itself: the
// key never enters a sandbox, and a search does not wait for one to start.
// The bot's query goes to Tavily. Neither it nor the key is ever logged.

import { errorType, getLogger } from "@brokk/telemetry";
import { ToolError } from "./types.js";

const log = getLogger("search");

const TAVILY_URL = "https://api.tavily.com/search";
const TIMEOUT_MS = 20_000;
const RESULTS_MAX = 8;

export interface SearchResult {
  title: string;
  url: string;
  text: string;
}

/** Tavily's answer to a request it did not serve, as a tool error. */
function refusal(status: number): ToolError {
  // Only the query varies between requests, so it is what was refused.
  if (status === 400 || status === 422)
    return new ToolError("bad_input", "query");
  // Too many a minute, or the plan's or pay-as-you-go credits are used up.
  if (status === 429 || status === 432 || status === 433)
    return new ToolError("search_limit");
  return new ToolError("search_unavailable");
}

export async function tavilySearch(
  apiKey: string,
  query: string,
): Promise<SearchResult[]> {
  let body: unknown;
  try {
    const res = await fetch(TAVILY_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      // `basic` costs one credit a search.
      body: JSON.stringify({
        query,
        search_depth: "basic",
        max_results: RESULTS_MAX,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      log.warn("search.refused", { "http.status_code": res.status });
      throw refusal(res.status);
    }
    body = await res.json();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    log.warn("search.failed", { "error.type": errorType(err) });
    throw new ToolError(
      err instanceof Error && err.name === "TimeoutError"
        ? "timeout"
        : "search_unavailable",
    );
  }
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) throw new ToolError("search_unavailable");
  return results.slice(0, RESULTS_MAX).flatMap((r: unknown) => {
    if (!r || typeof r !== "object") return [];
    const { title, url, content } = r as Record<string, unknown>;
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return [];
    return [
      {
        title: typeof title === "string" ? title : "",
        url,
        text: typeof content === "string" ? content : "",
      },
    ];
  });
}
